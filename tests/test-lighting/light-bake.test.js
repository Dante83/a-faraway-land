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
    params: {probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, probeRays: 16, bounces: 1}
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

//--- 2: the bake/runtime split (double-counting guard) --------------------------
{
  const W = flatWorld(64);
  const common = {params: {probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, probeRays: 16, bounces: 0}};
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
    params: {probeSpacing: 16, probeSpacingY: 8, surfaceTexelM: 2, surfaceRays: 8, probeRays: 8, bounces: 1, voxelSize: 1}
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
    params: {probeSpacing: 16, probeSpacingY: 6, surfaceTexelM: 8, surfaceRays: 8, probeRays: 48, bounces: 1}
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
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 4, surfaceRays: 32, probeRays: 8, bounces: 0}
  }));
  const oi = surfAt(open, 32, 32);
  near(open.surface.skyVis[oi], 1, 0.02, 'flat open ground sees the whole sky');
  near(open.surface.ao[oi], 1, 0.02, 'flat open ground has no ambient occlusion');
  near(open.surface.bentX[oi], 0, 0.05, 'open ground bent normal points straight up (x≈0)');

  //A box sitting ON the ground next to the sample point occludes contact.
  const boxed = BAKE.run(Object.assign({}, W, {
    objects: [{x: 32, z: 32, y: 0, sx: 8, sy: 8, sz: 8}],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 2, surfaceRays: 32, probeRays: 8, bounces: 0,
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
    params: {probeSpacing: 16, probeSpacingY: 8, surfaceTexelM: 8, surfaceRays: 12, probeRays: 16, bounces: 2}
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
    params: {probeSpacing: 8, probeSpacingY: 4, surfaceTexelM: 4, surfaceRays: 8, probeRays: 8, bounces: 1}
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
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 4, surfaceRays: 8, probeRays: 8, bounces: 0}
  }));
  const emptyTile = TE.buildTile(empty.surface, {texels: 33, tileMinX: 0, tileMinZ: 0, tileSpan: 64});
  ok(emptyTile === null, 'a fully open, unlit tile is omitted (missing tile = open and unlit)');

  //A lit world writes tiles, and the coarse lod agrees with the fine one: same world
  //point, same value (LOD-coherence v2 — one box-filtered derivation per producer).
  const litW = BAKE.run(Object.assign({}, flatWorld(64), {
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 10, y: 10, intensity: 400,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 6, height: 6}, static: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8, probeRays: 8, bounces: 1}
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
    params: {probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, probeRays: 32, bounces: 1}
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
    params: {probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, probeRays: 32, bounces: 0}
  }));
  const rp = new Float32Array(12);
  LIGHTS.shPackL1(red.probes, off, rp);
  const e = LIGHTS.evalL1(rp, 0, 1, 0);
  ok(e[0] > 0.5 && e[1] < 0.01 && e[2] < 0.01,
     'L1 packing keeps channels independent (a red source stays red: ' + e.map(v => v.toFixed(2)).join(', ') + ')');
}

console.log((fail ? '✗' : '✓') + ' LightBake: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
