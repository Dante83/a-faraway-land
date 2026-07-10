//SoundProbeBake → echo-engine frozen probe contract (Node, no DOM/Three).
//
//Bakes tiny synthetic worlds and checks the acoustic story reads correctly THROUGH
//echo-engine's own contract code (B.validate + B.trilerp), i.e. exactly the path the
//runtime will take:
//  1. contract shape: validate() accepts the bake output as-is
//  2. open plain      → dry, un-occluded, bright, no dominant arrival
//  3. deep canyon     → more reverb than the plain, arrival points UP (out of the slot)
//  4. walled room w/ a mouth (object boxes) → occluded, reverby, arrival points at the mouth
//  5. materials matter: a stone room rings longer + brighter than a moss room
//  6. solid probes are filled from their column's air (no garbage under the surface)
//  7. determinism: same inputs → byte-identical probes
//
//Run: node tests/test-sound/probe-bake.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const ECHO = '/home/david/Documents/webland/echo-engine';

const ALand = {};
['src/js/runtime/terrain/SoundProbeBake.js']
  .forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));
const Bake = ALand.runtime.terrain.SoundProbeBake;

global.Echo = {};
const echoBake = require(path.join(ECHO, 'src/js/core/bake/probe-contract.js'));

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }

//--- synthetic worlds --------------------------------------------------------
const W = 33, WORLD = 128, VR = [0, 100];
function flatGrid(hNorm){ return new Float32Array(W * W).fill(hNorm); }

//Deep open-ended slot canyon along z: floor 5m, plateau 40m, trench x∈[56,72].
function canyonGrid(){
  const g = new Float32Array(W * W);
  for(let y = 0; y < W; y++) for(let x = 0; x < W; x++){
    const wx = x / (W - 1) * WORLD;
    g[y * W + x] = (wx >= 56 && wx <= 72) ? 0.05 : 0.40;
  }
  return g;
}

const PARAMS = { probeSpacing: 8, probeSpacingY: 4, voxelSize: 2, rayCount: 64, maxRayDist: 64, headroom: 16 };

function bake(grid, objects, absorptionAt){
  return Bake.run({
    grid, w: W, h: W, worldX: WORLD, worldZ: WORLD, verticalRange: VR,
    objects: objects || [], absorptionAt: absorptionAt || null, params: PARAMS
  });
}

//Sample one contract field at a world point through echo-engine's REAL trilerp.
function sampleAt(result, p, field){
  return echoBake.trilerp(result, p, Bake.getter(result, field));
}

//--- 1. contract shape --------------------------------------------------------
const plain = bake(flatGrid(0.10));   //flat ground at 10m
ok(!!plain, 'bake runs on a flat world');
const v = echoBake.validate(plain);
ok(v.ok, 'echo validate() accepts the bake output: ' + (v.error || ''));
ok(plain.probes.length === plain.dims.nx * plain.dims.ny * plain.dims.nz * 8, 'packed probes: 8 floats per grid cell');
{
  let finite = true, rtOk = true, occOk = true, lpfOk = true;
  for(let i = 0; i < plain.probes.length; i += 8){
    for(let f = 0; f < 8; f++) if(!Number.isFinite(plain.probes[i + f])) finite = false;
    if(plain.probes[i] < 0.049 || plain.probes[i] > 6.01) rtOk = false;
    if(plain.probes[i + 4] < 0 || plain.probes[i + 4] > 1) occOk = false;
    if(plain.probes[i + 3] < 1499 || plain.probes[i + 3] > 20001) lpfOk = false;
  }
  ok(finite, 'every probe field is finite');
  ok(rtOk, 'rt60 within [0.05, 6]');
  ok(occOk, 'occlusion within [0, 1]');
  ok(lpfOk, 'lpfCutoff within [1500, 20000]');
}

//--- 2. open plain is dry -----------------------------------------------------
const openPt = { x: 64, y: 14, z: 64 };   //4m above the flat ground
const rtPlain  = sampleAt(plain, openPt, 'rt60');
const occPlain = sampleAt(plain, openPt, 'occlusion');
ok(rtPlain < 0.4, 'plain: dry (rt60 ' + rtPlain.toFixed(3) + ' < 0.4)');
ok(occPlain < 0.1, 'plain: un-occluded (occlusion ' + occPlain.toFixed(3) + ')');
ok(sampleAt(plain, openPt, 'lpfCutoff') > 15000, 'plain: bright (lpf near 20k)');
{
  const ax = sampleAt(plain, openPt, 'arrivalX'), ay = sampleAt(plain, openPt, 'arrivalY'), az = sampleAt(plain, openPt, 'arrivalZ');
  ok(Math.sqrt(ax * ax + ay * ay + az * az) < 0.35, 'plain: no dominant arrival direction (isotropic)');
}

//--- 3. slot canyon: more reverb, escape is UP --------------------------------
const canyon = bake(canyonGrid());
const canyonPt = { x: 64, y: 10, z: 64 };   //5m above the trench floor, 30m below the rims
const rtCanyon = sampleAt(canyon, canyonPt, 'rt60');
ok(rtCanyon > rtPlain + 0.1, 'canyon: more reverb than the plain (rt60 ' + rtCanyon.toFixed(3) + ' vs ' + rtPlain.toFixed(3) + ')');
ok(sampleAt(canyon, canyonPt, 'arrivalY') > 0.5, 'canyon: dominant arrival points up (the slot opening; ±z escapes cancel)');

//--- 4. walled room with a mouth (+x side open) -------------------------------
//Four object boxes on flat ground: three 2m-thick walls + a roof; the +x side is open.
//Interior ≈ x∈[54,74], z∈[54,74], y∈[10,20]; probes land at x=56,64,72.
const stone = { low: 0.02, mid: 0.03, high: 0.05 };
const moss  = { low: 0.35, mid: 0.70, high: 0.90 };
function room(abs){
  return [
    { x: 53, z: 64, sx: 2, sy: 10, sz: 24, absorption: abs },                 //-x wall
    { x: 64, z: 53, sx: 24, sy: 10, sz: 2, absorption: abs },                 //-z wall
    { x: 64, z: 75, sx: 24, sy: 10, sz: 2, absorption: abs },                 //+z wall
    { x: 64, z: 64, y: 20, sx: 24, sy: 2, sz: 24, absorption: abs }           //roof
  ];
}
const roomStone = bake(flatGrid(0.10), room(stone));
const roomPt = { x: 60, y: 15, z: 64 };   //inside, toward the back wall
const occRoom = sampleAt(roomStone, roomPt, 'occlusion');
const rtRoom  = sampleAt(roomStone, roomPt, 'rt60');
ok(occRoom > occPlain + 0.3, 'room: occluded vs plain (occlusion ' + occRoom.toFixed(3) + ')');
ok(rtRoom > rtPlain + 0.2, 'room: reverby vs plain (rt60 ' + rtRoom.toFixed(3) + ')');
ok(sampleAt(roomStone, roomPt, 'reverbGain') > sampleAt(plain, openPt, 'reverbGain'),
   'room: hotter reverb send than the plain');
{
  const ax = sampleAt(roomStone, roomPt, 'arrivalX'), ay = sampleAt(roomStone, roomPt, 'arrivalY'), az = sampleAt(roomStone, roomPt, 'arrivalZ');
  ok(ax > 0.4 && ax > Math.abs(az), 'room: arrival points at the mouth (+x) — got [' +
     ax.toFixed(2) + ', ' + ay.toFixed(2) + ', ' + az.toFixed(2) + ']');
}

//--- 5. materials shape the tail: stone rings, moss deadens --------------------
const roomMoss = bake(flatGrid(0.10), room(moss));
const rtMoss  = sampleAt(roomMoss, roomPt, 'rt60');
const lpfMoss = sampleAt(roomMoss, roomPt, 'lpfCutoff');
const lpfStone = sampleAt(roomStone, roomPt, 'lpfCutoff');
ok(rtRoom > rtMoss, 'stone room rings longer than moss room (rt60 ' + rtRoom.toFixed(3) + ' > ' + rtMoss.toFixed(3) + ')');
ok(lpfStone > lpfMoss + 500, 'stone room brighter than moss room (lpf ' + lpfStone.toFixed(0) + ' > ' + lpfMoss.toFixed(0) + ')');

//--- 6. painted-surface absorption reaches the bake ---------------------------
//Same canyon, but the whole surface painted moss vs stone: moss canyon is deader.
const canyonStone = bake(canyonGrid(), [], () => stone);
const canyonMoss  = bake(canyonGrid(), [], () => moss);
ok(sampleAt(canyonStone, canyonPt, 'rt60') > sampleAt(canyonMoss, canyonPt, 'rt60'),
   'painted stone canyon rings longer than painted moss canyon');

//--- 7. solid probes filled from the air above --------------------------------
{
  const nx = plain.dims.nx, ny = plain.dims.ny;
  //Column mid-grid: layer 0 sits below the terrain (bounds start 2m under the lowest
  //ground); it must equal the first AIR probe above it, not sealed-default garbage.
  const ix = nx >> 1, iz = plain.dims.nz >> 1;
  const bottom = (ix + nx * (0 + ny * iz)) * 8;
  let airIy = -1;
  const yStep = (plain.bounds.max.y - plain.bounds.min.y) / (ny - 1);
  for(let iy = 0; iy < ny; iy++){ if(plain.bounds.min.y + iy * yStep > 10.5){ airIy = iy; break; } }
  const air = (ix + nx * (airIy + ny * iz)) * 8;
  let same = true;
  for(let f = 0; f < 8; f++) if(plain.probes[bottom + f] !== plain.probes[air + f]) same = false;
  ok(airIy > 0 && same, 'below-ground probe copies the first air probe above it');
}

//--- 8. determinism ------------------------------------------------------------
{
  const again = bake(canyonGrid());
  let same = again.probes.length === canyon.probes.length;
  if(same) for(let i = 0; i < again.probes.length; i++) if(again.probes[i] !== canyon.probes[i]){ same = false; break; }
  ok(same, 'same inputs → byte-identical probes');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
