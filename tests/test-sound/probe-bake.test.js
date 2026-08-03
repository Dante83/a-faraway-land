//SoundProbeBake → echo-engine probe contract v2 (Node, no DOM/Three).
//
//Bakes tiny synthetic worlds and checks the acoustic story reads correctly THROUGH
//echo-engine's own contract code (B.validate + B.trilerp), i.e. exactly the path the
//runtime will take:
//  1. contract shape: validate() accepts the v2 bake output as-is (stride 12, ranges)
//  2. open plain      → dry, un-occluded, no dominant arrival
//  3. deep canyon     → more reverb than the plain, arrival points UP (out of the slot)
//  4. walled room w/ a mouth (object boxes) → occluded, reverby, arrival at the mouth
//  5. materials shape the TAIL per band: a stone room rings longer than a moss room,
//     and the moss room dies fastest up top (rt60High < rt60Low)
//  6. painted-surface acoustics reach the bake (acousticsAt sampler)
//  7. TRANSMISSION: a sealed wooden hut leaks bass (occLow < occHigh inside); the same
//     hut in stone is sealed across every band
//  8. SCATTERING: smooth walls → lower echoDensity than rough walls (slapback vs wash)
//  9. solid probes are filled from their column's air (no garbage under the surface)
// 10. determinism: same inputs → byte-identical probes (bounce RNG is seeded)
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
const STRIDE = Bake.STRIDE;

global.Echo = {};
const echoBake = require(path.join(ECHO, 'src/js/core/bake/probe-contract.js'));

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }

ok(STRIDE === 12 && Bake.VERSION === 2, 'v2 bake: stride 12, version 2');
ok(JSON.stringify(Bake.PROBE_FIELDS) === JSON.stringify(echoBake.PROBE_FIELDS),
   'PROBE_FIELDS mirror echo-engine byte-for-byte');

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

function bake(grid, objects, acousticsAt, extraParams){
  const params = Object.assign({}, PARAMS, extraParams || {});
  return Bake.run({
    grid, w: W, h: W, worldX: WORLD, worldZ: WORLD, verticalRange: VR,
    objects: objects || [], acousticsAt: acousticsAt || null, params
  });
}

//Sample one contract field at a world point through echo-engine's REAL trilerp.
function sampleAt(result, p, field){
  return echoBake.trilerp(result, p, Bake.getter(result, field));
}

//Surface structs (mirror the acoustics TABLE shapes).
const stoneAc = { absorption: { low: 0.02, mid: 0.03, high: 0.05 }, scattering: 0.15,
                  transmission: { low: 0, mid: 0, high: 0 } };
const mossAc  = { absorption: { low: 0.35, mid: 0.70, high: 0.90 }, scattering: 0.55,
                  transmission: { low: 0, mid: 0, high: 0 } };
const woodAc  = { absorption: { low: 0.10, mid: 0.10, high: 0.12 }, scattering: 0.25,
                  transmission: { low: 0.30, mid: 0.20, high: 0.10 } };

//--- 1. contract shape --------------------------------------------------------
const plain = bake(flatGrid(0.10));   //flat ground at 10m
ok(!!plain, 'bake runs on a flat world');
const v = echoBake.validate(plain);
ok(v.ok, 'echo validate() accepts the v2 bake output: ' + (v.error || ''));
ok(plain.probes.length === plain.dims.nx * plain.dims.ny * plain.dims.nz * STRIDE,
   'packed probes: 12 floats per grid cell');
{
  let finite = true, rtOk = true, occOk = true, denOk = true;
  for(let i = 0; i < plain.probes.length; i += STRIDE){
    for(let f = 0; f < STRIDE; f++) if(!Number.isFinite(plain.probes[i + f])) finite = false;
    for(let b = 0; b < 3; b++) if(plain.probes[i + b] < 0.049 || plain.probes[i + b] > 6.01) rtOk = false;
    for(let b = 6; b < 9; b++) if(plain.probes[i + b] < 0 || plain.probes[i + b] > 1) occOk = false;
    if(plain.probes[i + 5] < 0 || plain.probes[i + 5] > 1) denOk = false;
  }
  ok(finite, 'every probe field is finite');
  ok(rtOk, 'rt60 bands within [0.05, 6]');
  ok(occOk, 'occlusion bands within [0, 1]');
  ok(denOk, 'echoDensity within [0, 1]');
}

//--- 2. open plain is dry -----------------------------------------------------
const openPt = { x: 64, y: 14, z: 64 };   //4m above the flat ground
const rtPlain  = sampleAt(plain, openPt, 'rt60Mid');
const occPlain = sampleAt(plain, openPt, 'occMid');
ok(rtPlain < 0.4, 'plain: dry (rt60Mid ' + rtPlain.toFixed(3) + ' < 0.4)');
ok(occPlain < 0.1, 'plain: un-occluded (occMid ' + occPlain.toFixed(3) + ')');
{
  const ax = sampleAt(plain, openPt, 'arrivalX'), ay = sampleAt(plain, openPt, 'arrivalY'), az = sampleAt(plain, openPt, 'arrivalZ');
  ok(Math.sqrt(ax * ax + ay * ay + az * az) < 0.35, 'plain: no dominant arrival direction (isotropic)');
}

//--- 3. slot canyon: more reverb, escape is UP --------------------------------
const canyon = bake(canyonGrid());
const canyonPt = { x: 64, y: 10, z: 64 };   //5m above the trench floor, 30m below the rims
const rtCanyon = sampleAt(canyon, canyonPt, 'rt60Mid');
ok(rtCanyon > rtPlain + 0.1, 'canyon: more reverb than the plain (rt60Mid ' + rtCanyon.toFixed(3) + ' vs ' + rtPlain.toFixed(3) + ')');
ok(sampleAt(canyon, canyonPt, 'arrivalY') > 0.5, 'canyon: dominant arrival points up (the slot opening; ±z escapes cancel)');

//--- 4. walled room with a mouth (+x side open) -------------------------------
//Four object boxes on flat ground: three 2m-thick walls + a roof; the +x side is open.
//Interior ≈ x∈[54,74], z∈[54,74], y∈[10,20]; probes land at x=56,64,72.
function room(ac){
  return [
    { x: 53, z: 64, sx: 2, sy: 10, sz: 24, acoustics: ac },                 //-x wall
    { x: 64, z: 53, sx: 24, sy: 10, sz: 2, acoustics: ac },                 //-z wall
    { x: 64, z: 75, sx: 24, sy: 10, sz: 2, acoustics: ac },                 //+z wall
    { x: 64, z: 64, y: 20, sx: 24, sy: 2, sz: 24, acoustics: ac }           //roof
  ];
}
//Floor painted stone too — with the default (absorbent) floor the "stays bright" check
//below would legitimately fail: the room WOULD darken, through the floor.
const roomStone = bake(flatGrid(0.10), room(stoneAc), () => stoneAc);
const roomPt = { x: 60, y: 15, z: 64 };   //inside, toward the back wall
const occRoom = sampleAt(roomStone, roomPt, 'occMid');
const rtRoom  = sampleAt(roomStone, roomPt, 'rt60Mid');
ok(occRoom > occPlain + 0.3, 'room: occluded vs plain (occMid ' + occRoom.toFixed(3) + ')');
ok(rtRoom > rtPlain + 0.2, 'room: reverby vs plain (rt60Mid ' + rtRoom.toFixed(3) + ')');
ok(sampleAt(roomStone, roomPt, 'reverbGain') > sampleAt(plain, openPt, 'reverbGain'),
   'room: hotter reverb send than the plain');
{
  const ax = sampleAt(roomStone, roomPt, 'arrivalX'), ay = sampleAt(roomStone, roomPt, 'arrivalY'), az = sampleAt(roomStone, roomPt, 'arrivalZ');
  ok(ax > 0.4 && ax > Math.abs(az), 'room: arrival points at the mouth (+x) — got [' +
     ax.toFixed(2) + ', ' + ay.toFixed(2) + ', ' + az.toFixed(2) + ']');
}

//--- 5. materials shape the tail PER BAND --------------------------------------
const roomMoss = bake(flatGrid(0.10), room(mossAc), () => mossAc);
const rtMossM = sampleAt(roomMoss, roomPt, 'rt60Mid');
ok(rtRoom > rtMossM, 'stone room rings longer than moss room (rt60Mid ' + rtRoom.toFixed(3) + ' > ' + rtMossM.toFixed(3) + ')');
{
  const mLow = sampleAt(roomMoss, roomPt, 'rt60Low'), mHigh = sampleAt(roomMoss, roomPt, 'rt60High');
  ok(mHigh < mLow * 0.75, 'moss room dies fastest up top (rt60High ' + mHigh.toFixed(3) + ' < rt60Low ' + mLow.toFixed(3) + ')');
  const sLow = sampleAt(roomStone, roomPt, 'rt60Low'), sHigh = sampleAt(roomStone, roomPt, 'rt60High');
  ok(sHigh > sLow * 0.8, 'stone room stays bright to the end (rt60High ≈ rt60Low)');
}

//--- 6. painted-surface acoustics reach the bake --------------------------------
//Same canyon, but the whole surface painted moss vs stone: moss canyon is deader.
const canyonStone = bake(canyonGrid(), [], () => stoneAc);
const canyonMoss  = bake(canyonGrid(), [], () => mossAc);
ok(sampleAt(canyonStone, canyonPt, 'rt60Mid') > sampleAt(canyonMoss, canyonPt, 'rt60Mid'),
   'painted stone canyon rings longer than painted moss canyon');

//--- 7. transmission: the wooden hut leaks bass ---------------------------------
//SEALED box (all four walls + roof): in stone every band reads sealed; in wood the
//per-metre transmission (bass first) leaks energy out → occLow < occHigh inside.
function sealedHut(ac){
  return room(ac).concat([{ x: 75, z: 64, sx: 2, sy: 10, sz: 24, acoustics: ac }]);   //+x wall
}
const hutWood  = bake(flatGrid(0.10), sealedHut(woodAc));
const hutStone = bake(flatGrid(0.10), sealedHut(stoneAc));
const hutPt = { x: 64, y: 15, z: 64 };
{
  const wLow = sampleAt(hutWood, hutPt, 'occLow'), wHigh = sampleAt(hutWood, hutPt, 'occHigh');
  const sLow = sampleAt(hutStone, hutPt, 'occLow'), sHigh = sampleAt(hutStone, hutPt, 'occHigh');
  ok(wLow < wHigh - 0.1, 'wooden hut: bass leaks (occLow ' + wLow.toFixed(3) + ' < occHigh ' + wHigh.toFixed(3) + ')');
  ok(sLow > 0.9 && sHigh > 0.9, 'stone hut: sealed across every band (occLow ' + sLow.toFixed(3) + ', occHigh ' + sHigh.toFixed(3) + ')');
  ok(wLow < sLow - 0.1, 'wood passes what stone blocks (occLow ' + wLow.toFixed(3) + ' < ' + sLow.toFixed(3) + ')');
}

//--- 8. scattering: smooth walls slap, rough walls wash --------------------------
const smoothAc = { absorption: stoneAc.absorption, scattering: 0.05, transmission: stoneAc.transmission };
const roughAc  = { absorption: stoneAc.absorption, scattering: 0.95, transmission: stoneAc.transmission };
const roomSmooth = bake(flatGrid(0.10), room(smoothAc));
const roomRough  = bake(flatGrid(0.10), room(roughAc));
{
  const dSmooth = sampleAt(roomSmooth, roomPt, 'echoDensity');
  const dRough  = sampleAt(roomRough, roomPt, 'echoDensity');
  ok(dSmooth < dRough - 0.2, 'smooth room → sparse echo, rough room → dense wash (echoDensity ' +
     dSmooth.toFixed(3) + ' < ' + dRough.toFixed(3) + ')');
  ok(sampleAt(plain, openPt, 'echoDensity') > 0.3, 'open plain: no distinct slapback surface dominates');
}

//--- 9. solid probes filled from the air above ----------------------------------
{
  const nx = plain.dims.nx, ny = plain.dims.ny;
  //Column mid-grid: layer 0 sits below the terrain (bounds start 2m under the lowest
  //ground); it must equal the first AIR probe above it, not sealed-default garbage.
  const ix = nx >> 1, iz = plain.dims.nz >> 1;
  const bottom = (ix + nx * (0 + ny * iz)) * STRIDE;
  let airIy = -1;
  const yStep = (plain.bounds.max.y - plain.bounds.min.y) / (ny - 1);
  for(let iy = 0; iy < ny; iy++){ if(plain.bounds.min.y + iy * yStep > 10.5){ airIy = iy; break; } }
  const air = (ix + nx * (airIy + ny * iz)) * STRIDE;
  let same = true;
  for(let f = 0; f < STRIDE; f++) if(plain.probes[bottom + f] !== plain.probes[air + f]) same = false;
  ok(airIy > 0 && same, 'below-ground probe copies the first air probe above it');
}

//--- 10. determinism (bounce RNG is seeded per probe) ----------------------------
{
  const again = bake(canyonGrid());
  let same = again.probes.length === canyon.probes.length;
  if(same) for(let i = 0; i < again.probes.length; i++) if(again.probes[i] !== canyon.probes[i]){ same = false; break; }
  ok(same, 'same inputs → byte-identical probes');
}

//--- 11. maxBounces:0 degrades to a first-hit census (v1 behaviour) --------------
{
  const noBounce = bake(canyonGrid(), [], null, { maxBounces: 0 });
  ok(!!noBounce && echoBake.validate(noBounce).ok, 'maxBounces:0 still bakes a valid field');
  ok(sampleAt(noBounce, canyonPt, 'rt60Mid') > 0.1, 'no-bounce canyon still reverberates');
}

//--- planGrid: the cost preview, and the clamp that used to lie silently ------------------
{
  const Bake = ALand.runtime.terrain.SoundProbeBake;

  //Small world, shallow relief: the requested spacing is honoured exactly, no cap in sight.
  //(Note the vertical cap is TIGHT — only 12 layers by default — so even a 128m-tall world
  //at 8m spacing is already clamped. That is itself worth knowing.)
  const small = Bake.planGrid(512, 512, 64, { probeSpacing: 16, probeSpacingY: 8 });
  ok(small.nx === 33, 'planGrid: 512m at 16m spacing → 33 probes per axis');
  ok(Math.abs(small.spacingX - 16) < 1e-6, 'planGrid: small world gets the spacing it asked for');
  ok(!small.clampedXZ && !small.clampedY, 'planGrid: nothing clamped');
  //…and the vertical cap bites far sooner than anyone would guess.
  const tall = Bake.planGrid(512, 512, 128, { probeSpacing: 16, probeSpacingY: 8 });
  ok(tall.clampedY, 'planGrid: 12 layers is not many — a 128m-tall world already clamps');

  //Large world: THE BUG. probeSpacing is advisory — the cap wins and the real gap is far
  //wider than requested, which is why turning spacing down appeared to do nothing.
  const big = Bake.planGrid(8192, 4096, 900, { probeSpacing: 8, probeSpacingY: 8,
                                               maxProbesPerAxis: 160, maxProbeLayers: 12 });
  ok(big.clampedXZ, 'planGrid: a big world reports that the XZ cap overrode the request');
  ok(big.clampedY, 'planGrid: …and the vertical cap too');
  ok(big.nx === 160, 'planGrid: clamped to maxProbesPerAxis');
  ok(big.spacingX > 50, 'planGrid: REAL spacing is ~51m, not the 8m requested (got ' +
     big.spacingX.toFixed(1) + 'm)');
  //Asking for an even finer spacing changes nothing once clamped — the honest signal.
  const finer = Bake.planGrid(8192, 4096, 900, { probeSpacing: 2, probeSpacingY: 8,
                                                 maxProbesPerAxis: 160, maxProbeLayers: 12 });
  ok(finer.nx === big.nx, 'planGrid: past the cap, a finer request buys literally nothing');

  //Bytes are what the caps defend: probe count is cubic and every probe ships.
  ok(big.bytes === big.count * Bake.STRIDE * 4, 'planGrid: bytes = probes × stride × 4');
  ok(big.bytes > 10e6, 'planGrid: the default grid is already a ~15MB download');

  //Rays cost TIME, not BYTES — the distinction the quality presets are built on.
  const fewRays = Bake.planGrid(1024, 1024, 128, { rayCount: 48 });
  const manyRays = Bake.planGrid(1024, 1024, 128, { rayCount: 4096 });
  ok(fewRays.bytes === manyRays.bytes, 'planGrid: 85× the rays ships the SAME number of bytes');
  ok(Bake.costOf(manyRays) > Bake.costOf(fewRays), '…but costs more bake time');

  //Every preset must stay inside a downloadable artifact on a big world.
  for(const name of Object.keys(Bake.QUALITY)){
    const p = Bake.planGrid(8192, 8192, 1200, Bake.QUALITY[name]);
    ok(p.bytes < 40e6, 'preset ' + name + ' stays under 40MB shipped (' +
       (p.bytes / 1e6).toFixed(1) + 'MB)');
  }

  //planGrid must agree with what run() actually produced — they literally share the code,
  //and this pins that they keep sharing it. A cost preview that disagrees with the bake is
  //worse than no preview.
  const real = bake(flatGrid(0.2));
  const span = real.bounds.max.y - real.bounds.min.y;
  const planned = Bake.planGrid(WORLD, WORLD, span, PARAMS);
  ok(planned.nx === real.dims.nx, 'planGrid agrees with the real bake (nx)');
  ok(planned.nz === real.dims.nz, 'planGrid agrees with the real bake (nz)');
  ok(planned.ny === real.dims.ny, 'planGrid agrees with the real bake (ny)');
  ok(planned.bytes === real.probes.length * 4, 'planGrid predicts the real payload size');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
