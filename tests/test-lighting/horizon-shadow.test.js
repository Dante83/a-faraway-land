//HorizonShadow checks (Node, no DOM/THREE — packer + reference sampler are pure).
//
//  1. Atlas parity: sampleAngle at texel centers == T.horizonAngleAt on the raw bake
//     field, across random texels and azimuths (packing + slice bilinear are lossless
//     where hardware bilinear would be).
//  2. Flat world: never shadowed for any sun above the horizon.
//  3. A wall: ground east of it is dark under a low western sun, lit under a high one,
//     and the sun-facing side stays lit. The whole point of the map.
//  4. sunAngles convention: +y = zenith, azimuth 0 = North (+z), 90° = East (+x).
//
//Run: node tests/test-lighting/horizon-shadow.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
['src/js/runtime/terrain/HorizonBake.js', 'src/js/runtime/terrain/HorizonShadow.js']
  .forEach(f => new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {}));

const T = ALand.runtime.terrain;
const HS = T.HorizonShadow;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }
function near(a, b, eps, msg){ ok(Math.abs(a - b) <= eps, msg + ` (${a} vs ${b})`); }

//--- world: 64×64, spacing 4 m, flat at 0 with a 40 m wall column at x=32 ------------
const W = 64, H = 64, SP = 4;
const flat = new Float32Array(W * H);
const walled = new Float32Array(W * H);
for(let y = 0; y < H; y++) walled[y * W + 32] = 40;   //north-south wall, 40 m tall

const bakeFlat = T.HorizonBake.run({ grid: flat,   w: W, h: H, geom: { spacingWorld: SP, vScale: 1 } });
//stepGrowth 1.0 = exact linear march: the default 1.3 exponential hop can step clean
//over this 1-texel-wide test picket (real ridges are many texels wide; a synthetic
//1-texel wall is the pathological case the growth trades away).
const bakeWall = T.HorizonBake.run({ grid: walled, w: W, h: H, geom: { spacingWorld: SP, vScale: 1 }, params: { stepGrowth: 1.0 } });
const atlasFlat = HS.buildAtlas(bakeFlat);
const atlasWall = HS.buildAtlas(bakeWall);

//1 — parity with the field the insolation bake reads
let maxErr = 0;
for(let i = 0; i < 500; i++){
  const x = (Math.random() * W) | 0, y = (Math.random() * H) | 0;
  const az = Math.random() * Math.PI * 2;
  const ref = T.horizonAngleAt(bakeWall.horizon, (y * W + x) * bakeWall.K, bakeWall.K, az);
  const got = HS.sampleAngle(atlasWall, (x + 0.5) / W, (y + 0.5) / H, az);
  maxErr = Math.max(maxErr, Math.abs(got - ref));
}
ok(maxErr < 1e-5, `atlas parity with horizonAngleAt (maxErr ${maxErr})`);

//2 — flat world: fully lit for any sun above the horizon
let allLit = true;
for(let i = 0; i < 200; i++){
  const s = HS.sampleShadow(atlasFlat, Math.random(), Math.random(), Math.random() * Math.PI * 2, 0.15);
  if(s < 0.999) allLit = false;
}
ok(allLit, 'flat world is lit everywhere at 0.15 rad altitude');

//3 — the wall. Ground texel 10 east of it (x=42): wall top is 40 m up, 40 m away → the
//skyline toward the WEST (az 270°) sits at atan2(40, 40) = 45°. A western sun at 20°
//must shadow it; at 60° it must clear the wall; the WEST side (x=22) under the same
//western sun stays lit (its wall is to the EAST).
const az = HS.sunAngles({ x: -1, y: 0, z: 0 }).azimuth;                 //due West = 270°
near(az, Math.PI * 1.5, 1e-9, 'due-west azimuth is 270°');
const uE = (42 + 0.5) / W, uW = (22 + 0.5) / W, v = (32 + 0.5) / H;
ok(HS.sampleShadow(atlasWall, uE, v, az, 20 * Math.PI / 180) < 0.01, 'east of wall dark at 20° western sun');
ok(HS.sampleShadow(atlasWall, uE, v, az, 60 * Math.PI / 180) > 0.99, 'east of wall lit at 60° western sun');
ok(HS.sampleShadow(atlasWall, uW, v, az, 20 * Math.PI / 180) > 0.99, 'west of wall lit under western sun');
//shadow-edge altitude ≈ 45°: smoothstep must be mid-transition there
const edge = HS.sampleShadow(atlasWall, uE, v, az, Math.atan2(40, (42 - 32) * SP));
ok(edge > 0.05 && edge < 0.95, `smoothstep transitions at the exact skyline (${edge})`);

//4 — sunAngles convention
near(HS.sunAngles({ x: 0, y: 1, z: 0 }).altitude, Math.PI / 2, 1e-9, 'zenith altitude 90°');
near(HS.sunAngles({ x: 0, y: 0, z: 1 }).azimuth, 0, 1e-9, 'north azimuth 0');
near(HS.sunAngles({ x: 1, y: 0, z: 0 }).azimuth, Math.PI / 2, 1e-9, 'east azimuth 90°');
near(HS.sunAngles({ x: 1, y: 1, z: 0 }).altitude, Math.PI / 4, 1e-9, '45° altitude');

//--- 5 — SHADER PARITY -----------------------------------------------------------------
//terrain.frag samples this atlas itself, and its GLSL cannot be run here. So transcribe it
//back — including the GPU's bilinear filter — and require it to agree with sampleAngle.
//Every disagreement this can catch (a half-texel offset, a wrong slice origin, an azimuth
//bin off by one) is invisible in Node and shows up on screen only as a subtly wrong shadow,
//which is exactly the kind of bug you cannot debug by looking at it. If terrain.frag's
//horizonSlice/horizonAngle change, change these with them.

//GL_LINEAR + CLAMP_TO_EDGE on a single-channel texture.
function texture2D(atlas, u, v){
  const px = u * atlas.texW - 0.5, py = v * atlas.texH - 0.5;
  const x0 = Math.floor(px), y0 = Math.floor(py);
  const tx = px - x0, ty = py - y0;
  const cx = (x) => Math.min(atlas.texW - 1, Math.max(0, x));
  const cy = (y) => Math.min(atlas.texH - 1, Math.max(0, y));
  const at = (x, y) => atlas.data[cy(y) * atlas.texW + cx(x)];
  return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty)
       + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
}
//Transcription of terrain.frag's horizonSlice().
function glslSlice(atlas, k, u, v){
  const w = atlas.w, h = atlas.h, cols = atlas.cols, rows = atlas.rows;
  const fx = Math.min(w - 1, Math.max(0, u * w - 0.5));
  const fy = Math.min(h - 1, Math.max(0, v * h - 0.5));
  const ox = (k % cols) * w, oy = Math.floor(k / cols) * h;
  return texture2D(atlas, (ox + fx + 0.5) / (cols * w), (oy + fy + 0.5) / (rows * h));
}
//Transcription of terrain.frag's horizonAngle().
function glslAngle(atlas, u, v, az){
  const K = atlas.K, TAU = Math.PI * 2;
  const fb = (((az % TAU) + TAU) % TAU) * (K / TAU);      //GLSL mod() is never negative
  const b0 = Math.min(Math.floor(fb), K - 1);
  const b1 = (b0 + 1 >= K) ? 0 : b0 + 1;
  const t = fb - b0;
  return glslSlice(atlas, b0, u, v) * (1 - t) + glslSlice(atlas, b1, u, v) * t;
}

//Arbitrary uv, not just texel centers: a half-texel error hides at a texel center.
let shErr = 0;
for(let i = 0; i < 2000; i++){
  const u = Math.random(), v = Math.random(), a = (Math.random() * 4 - 2) * Math.PI;
  shErr = Math.max(shErr, Math.abs(glslAngle(atlasWall, u, v, a) - HS.sampleAngle(atlasWall, u, v, a)));
}
ok(shErr < 1e-6, `terrain.frag horizon math matches HorizonShadow.sampleAngle (maxErr ${shErr})`);

//Negative and >2PI azimuths must fold to the same bin (GLSL mod vs JS %: JS keeps the sign).
near(glslAngle(atlasWall, 0.5, 0.5, -Math.PI / 2), glslAngle(atlasWall, 0.5, 0.5, 1.5 * Math.PI),
     1e-6, 'negative azimuth wraps like the shader');

//6 — NO CROSS-SLICE BLEED. The one real hazard of packing K bins into one texture: bilinear
//filtering at a slice's edge reaching into the bin next door. Give every slice a distinct
//constant and demand each reads back exactly, right out to the borders (u=0 and u=1) where
//the filter footprint hangs off the edge.
const KB = 24, WB = 16, HB = 16;
const flatBins = { K: KB, w: WB, h: HB, horizon: new Float32Array(WB * HB * KB) };
for(let idx = 0; idx < WB * HB; idx++)
  for(let k = 0; k < KB; k++) flatBins.horizon[idx * KB + k] = k + 1;
const atlasBins = HS.buildAtlas(flatBins);
let bleed = 0;
for(let k = 0; k < KB; k++){
  for(const u of [0, 0.5 / WB, 0.5, 1 - 0.5 / WB, 1]){
    for(const v of [0, 0.5, 1]) bleed = Math.max(bleed, Math.abs(glslSlice(atlasBins, k, u, v) - (k + 1)));
  }
}
ok(bleed === 0, `slice filtering never bleeds into a neighbouring azimuth bin (max drift ${bleed})`);

//7 — SHARDED SWEEP. The atlas is no longer downloaded: a build recomputes it at load
//(runtime/terrain/HorizonRuntime.js), sharding the compass across workers because the bins
//are independent. That independence is the whole basis of the optimisation and nothing else
//checks it — so sweep the same terrain four ways and demand the stitched atlas is
//BIT-IDENTICAL to one whole-compass bake. Ranges deliberately uneven (6/6/7/5), because
//HorizonRuntime spreads a remainder and an off-by-one in the local-vs-global k index would
//land every shard's slices one bin over, which reads as "the shadows point slightly wrong"
//and nothing louder.
const KS = 24;
const wholeBake = T.HorizonBake.run({ grid: walled, w: W, h: H, geom: { spacingWorld: SP, vScale: 1 },
                                      params: { azimuths: KS } });
const wholeAtlas = HS.buildAtlas(wholeBake);
ok(wholeBake.kFrom === 0 && wholeBake.kCount === KS,
   `an unranged bake reports the whole compass (kFrom ${wholeBake.kFrom}, kCount ${wholeBake.kCount})`);

const stitched = new Float32Array(wholeAtlas.data.length);
for(const [kFrom, kCount] of [[0, 6], [6, 6], [12, 7], [19, 5]]){
  const shard = T.HorizonBake.run({ grid: walled, w: W, h: H, geom: { spacingWorld: SP, vScale: 1 },
                                    params: { azimuths: KS, kFrom, kCount } });
  ok(shard.horizon.length === W * H * kCount,
     `a shard allocates only its own bins (${shard.horizon.length} for ${kCount} of ${KS})`);
  HS.buildAtlas(shard, { into: stitched });
}
let shardDiff = 0;
for(let i = 0; i < stitched.length; i++) if(stitched[i] !== wholeAtlas.data[i]) shardDiff++;
ok(shardDiff === 0, `four shards stitch to a bit-identical atlas (${shardDiff} texels differ)`);

//And the range is CLAMPED, not trusted: HorizonRuntime derives shard counts from
//hardwareConcurrency, so a machine that reports something silly must not read off the end.
const over = T.HorizonBake.run({ grid: walled, w: W, h: H, geom: { spacingWorld: SP, vScale: 1 },
                                 params: { azimuths: KS, kFrom: 20, kCount: 99 } });
ok(over.kFrom === 20 && over.kCount === 4, `an over-long range clamps to K (got ${over.kFrom}+${over.kCount})`);

console.log(`horizon-shadow: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
