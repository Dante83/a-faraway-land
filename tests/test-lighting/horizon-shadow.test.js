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

//7 — DISK ROUND TRIP. save.js exportHorizonShadow packs the angle into R/G of an RGBA PNG
//and LightReader.angleFromRG unpacks it; the two are written in different files, in different
//halves of the codebase, and nothing but this test holds them to the same contract. The
//encoder is copied verbatim from save.js:1508-1517 (it lives inside a browser-only IIFE), so
//if that loop ever changes without this one, the copy is what fails.
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/streaming/LightReader.js'), 'utf8'))(ALand);
const angleFromRG = ALand.runtime.streaming.LightReader.decode.angleFromRG;

function encodeRG(angle){                                    //verbatim from save.js
  const t0 = (angle + Math.PI / 2) / Math.PI;
  let t = t0;
  if(!(t >= 0)) t = 0; else if(t > 1) t = 1;
  const v = Math.round(t * 65535);
  return [(v >> 8) & 255, v & 255];
}

//Every representable code must survive encode(decode(v)) === v — the whole domain, not a
//sample of it. An off-by-one in either shift shows up here and nowhere else.
let codeErr = -1;
for(let v = 0; v <= 65535; v++){
  const a = angleFromRG((v >> 8) & 255, v & 255);
  const rt = encodeRG(a);
  if((((rt[0] << 8) | rt[1]) >>> 0) !== v){ codeErr = v; break; }
}
ok(codeErr < 0, `all 65536 codes round-trip exactly (first failure at ${codeErr})`);

//And the other direction: a real angle survives to within half a quantum (pi/65535/2).
const QUANT = Math.PI / 65535;
let angErr = 0;
for(let i = 0; i < 5000; i++){
  const a = (Math.random() - 0.5) * Math.PI;                 //the encodable range
  const rg = encodeRG(a);
  angErr = Math.max(angErr, Math.abs(angleFromRG(rg[0], rg[1]) - a));
}
ok(angErr <= QUANT / 2 + 1e-12, `angles round-trip within half a quantum (maxErr ${angErr})`);

//Endpoints, and the sentinel that has to survive the trip UNCHANGED. NO_HORIZON was -PI
//once — out of band for an angle defined on [-PI/2, +PI/2], so the exporter clamped it and
//the live atlas and the shipped one disagreed by half a radian wherever open ground met a
//skyline (and both bilinearly filter, so that difference spread into the neighbouring
//texels). It is -PI/2 now, which is IN band: the clamp became a no-op and the two agree.
near(angleFromRG(...encodeRG(-Math.PI / 2)), -Math.PI / 2, 1e-9, 'lower endpoint is exact');
near(angleFromRG(...encodeRG(Math.PI / 2)), Math.PI / 2, 1e-9, 'upper endpoint is exact');
ok(!Number.isNaN(angleFromRG(...encodeRG(NaN))), 'NaN encodes to a finite angle, not garbage');

//A whole atlas: pack the walled bake to bytes, unpack, and demand the shadow it casts is
//unchanged. This is the assertion that would have caught a channel swap.
const packed = new Uint8Array(atlasWall.data.length * 4);
for(let i = 0; i < atlasWall.data.length; i++){
  const rg = encodeRG(atlasWall.data[i]);
  packed[i * 4] = rg[0]; packed[i * 4 + 1] = rg[1]; packed[i * 4 + 3] = 255;
}
const unpacked = { ...atlasWall, data: new Float32Array(atlasWall.data.length) };
for(let i = 0; i < unpacked.data.length; i++)
  unpacked.data[i] = angleFromRG(packed[i * 4], packed[i * 4 + 1]);

let shadowErr = 0;
for(let i = 0; i < 2000; i++){
  const u = Math.random(), v = Math.random(), az = Math.random() * Math.PI * 2;
  const alt = Math.random() * 0.8;
  shadowErr = Math.max(shadowErr, Math.abs(HS.sampleShadow(unpacked, u, v, az, alt) -
                                           HS.sampleShadow(atlasWall, u, v, az, alt)));
}
ok(shadowErr < 1e-3, `a disk round-tripped atlas casts the same shadow (maxErr ${shadowErr})`);

console.log(`horizon-shadow: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
