//Sound authoring → echo-engine contract checks (Node, no DOM/Three needed for the core).
//
//Covers the vertical slice landed this pass:
//  1. emitters fold through ObjectCompositor (kind-agnostic op-log replay)
//  2. SoundscapeExport.build → a manifest echo-engine's REAL validateManifest accepts,
//     with the point/listener/line emitter shapes + clip-derived range + materialAbsorption
//  3. getMaterialMaskAt returns normalised { name: weight } over a synthetic splat tile
//
//Run: node tests/test-sound/sound.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const ECHO = '/home/david/Documents/webland/echo-engine';

//Permissive THREE stub so TerrainDirector.js top-level `new THREE.*()` no-ops (we only call
//pure prototype methods). Emitter GIZMO rendering isn't exercised here.
global.THREE = new Proxy({}, { get: () => function(){ return { set(){ return this; } }; } });

const ALand = {};
[
  'src/js/core/acoustics.js',
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/layers/ObjectCompositor.js',
  'src/js/runtime/objects/SoundscapeExport.js',
  'src/js/runtime/director/TerrainDirector.js'
].forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));

//echo-engine's real validator (module.exports = Echo.runtime.streaming).
global.Echo = {};
const echoStreaming = require(path.join(ECHO, 'src/js/runtime/streaming/SoundscapeStreamer.js'));
const echoMaterials = require(path.join(ECHO, 'src/js/core/medium/material-absorption.js'));

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (got ' + JSON.stringify(a) + ')'); }

//--- 1 + 2: fold emitters → build manifest → validate against echo ----------
const soundLayer = {
  kind: 'sound',
  opLog: { ops: [
    { kind: 'place', payload: { instances: [
      { id: 'e-point', assetId: 'bird', emitterKind: 'point', x: 120, z: -80, yOffset: 4 },
      { id: 'e-listen', assetId: 'wind', emitterKind: 'listener', x: 0, z: 0 },
      { id: 'e-line', assetId: 'river', emitterKind: 'line', x: 50, z: 50,
        points: [[0, 0, 0], [100, 2, 100]] }
    ] } },
    { kind: 'erase', payload: { removedIds: ['ghost'] } }   //no-op tombstone, exercises fold
  ] }
};
const emitters = ALand.runtime.layers.ObjectCompositor.fold(soundLayer);
eq(emitters.length, 3, 'fold yields 3 emitters');

const soundAssets = [
  { id: 'bird',  config: { gain: 0.8, refDistance: 2, maxDistance: 60, distanceModel: 'inverse', loop: true } },
  { id: 'wind',  config: { gain: 0.5, loop: true, distanceModel: 'inverse' } },
  { id: 'river', config: { gain: 1.0, refDistance: 3, maxDistance: 90, distanceModel: 'inverse', loop: true } }
];
const materials = [
  { name: 'meadow-grass', surfaceType: 'grass' },
  { name: 'granite',      surfaceType: 'rock', acoustic: { mid: 0.02 } },
  { name: 'plain-dirt' }   //no surfaceType → default coeffs
];

const manifest = ALand.runtime.SoundscapeExport.build({
  bounds: { size: [512, 512], verticalRange: [0, 200] },
  emitters, soundAssets, materials,
  heightAt: (x, z) => 10
});

const v = echoStreaming.validateManifest(manifest);
ok(v.ok, 'echo validateManifest accepts our soundscape.json: ' + (v.error || ''));

const byId = {}; manifest.emitters.forEach(e => byId[e.id] = e);
eq(byId['e-point'].kind, 'point', 'point emitter kind');
eq(byId['e-point'].position, [120, 14, -80], 'point emitter position = [x, height+yOffset, z]');
eq(byId['e-point'].refDistance, 2, 'point emitter refDistance from clip');
eq(byId['e-point'].maxDistance, 60, 'point emitter maxDistance from clip');
ok(byId['e-listen'].kind === 'listener' && byId['e-listen'].position === undefined, 'listener has no position');
ok(byId['e-listen'].distanceModel === undefined, 'listener has no distance model (no falloff)');
ok(byId['e-line'].kind === 'line' && Array.isArray(byId['e-line'].points) && byId['e-line'].position === undefined,
   'line emitter carries points, no position');
eq(byId['e-line'].maxDistance, 90, 'line emitter maxDistance from clip');

//assets[]: every clip, gain carried through.
eq(manifest.assets.length, 3, 'manifest has 3 assets');
eq(manifest.assets[0], { id: 'bird', url: 'bird', gain: 0.8 }, 'asset entry {id,url,gain}');

//materialAbsorption: matches echo's OWN table for the surface types (byte-identical mirror
//— compared band-by-band since echo entries also carry scattering/transmission), partial
//override respected, unset → default.
const absOnly = (e) => ({ low: e.low, mid: e.mid, high: e.high });
eq(manifest.materialAbsorption['meadow-grass'], absOnly(echoMaterials.MATERIALS.grass), 'grass absorption == echo table');
eq(manifest.materialAbsorption['granite'].mid, 0.02, 'rock override mid respected');
eq(manifest.materialAbsorption['granite'].low, echoMaterials.MATERIALS.rock.low, 'rock override keeps table low');
eq(manifest.materialAbsorption['plain-dirt'], absOnly(echoMaterials.MATERIALS.default), 'unset material → default absorption');

//FULL-TABLE lockstep: every a-land surface type mirrors echo's entry byte-for-byte —
//absorption bands, scattering AND transmission (the maintenance obligation both headers
//declare, now enforced across all v2 fields).
{
  const alTable = ALand.core.acoustics.TABLE;
  let locked = true, missing = false;
  ALand.core.acoustics.SURFACE_TYPES.forEach(t => {
    const a = alTable[t], e = echoMaterials.MATERIALS[t];
    if(!e){ missing = true; return; }
    if(a.low !== e.low || a.mid !== e.mid || a.high !== e.high) locked = false;
    if(a.scattering !== e.scattering) locked = false;
    if(JSON.stringify(a.transmission) !== JSON.stringify(e.transmission)) locked = false;
    //The WIND block is mirrored too, and it has to be locked here or it is the one property
    //that can drift silently: nothing consumes it on both sides in the same process, so a
    //value that disagrees produces a sound rather than an error.
    if(JSON.stringify(a.wind) !== JSON.stringify(e.wind)) locked = false;
  });
  ok(!missing && locked, 'acoustics TABLE mirrors echo MATERIALS across absorption+scattering+transmission+wind');
}

//Every surface type carries a COMPLETE wind block. A missing key is undefined arithmetic
//downstream — NaN in a gain, which is silence with nothing in any console.
{
  const KEYS = ['dMm', 'spreadOct', 'rustle', 'tilt', 'level0', 'speedExp', 'contactHz', 'creak'];
  const T = ALand.core.acoustics.TABLE;
  let bad = [];
  ALand.core.acoustics.SURFACE_TYPES.forEach(t => {
    const w = T[t] && T[t].wind;
    if(!w) return bad.push(t + ':missing');
    KEYS.forEach(k => { if(typeof w[k] !== 'number' || !isFinite(w[k])) bad.push(t + '.' + k); });
  });
  ok(bad.length === 0, 'every surface type has a complete wind block' + (bad.length ? ' — ' + bad.join(', ') : ''));
}

//The pine/oak split is the whole reason the two rows exist, so assert it is REAL and not
//two near-identical rows that happen to have different names.
{
  const n = ALand.core.acoustics.TABLE.needleleaf.wind;
  const b = ALand.core.acoustics.TABLE.broadleaf.wind;
  ok(b.rustle - n.rustle > 0.5, `needleleaf is tonal and broadleaf impulsive (rustle ${n.rustle} vs ${b.rustle})`);
  ok(n.dMm < b.dMm, `a needle is thinner than a leaf stalk, so it sings higher (${n.dMm} vs ${b.dMm} mm)`);
  ok(n.speedExp > b.speedExp, `a dipole tone steepens faster in wind than contact rustle (${n.speedExp} vs ${b.speedExp})`);
  //'foliage' is the pre-split row and must stay BETWEEN them, or an unauthored world starts
  //sounding confidently like the wrong tree.
  const f = ALand.core.acoustics.TABLE.foliage.wind;
  ok(f.rustle > n.rustle && f.rustle < b.rustle, 'foliage sits between needleleaf and broadleaf');

  //A PALM IS A THIRD THING, not a blend of the two. Its distinction is the RHYTHM, not the
  //spectrum: at high `rustle` the broadband floor swamps the Strouhal peak, so an oak and a
  //palm land ~0.2 octaves apart in spectral centroid and would be indistinguishable if
  //contactHz were still the hardcoded constant it used to be.
  const p = ALand.core.acoustics.TABLE.palm.wind;
  ok(p.dMm > b.dMm, 'a palm leaflet edge is thicker than an oak stalk (' + p.dMm + ' vs ' + b.dMm + ' mm)');
  ok(b.contactHz > p.contactHz * 2, 'and an oak rushes far faster than a palm clatters (' +
     b.contactHz + ' vs ' + p.contactHz + ' Hz)');
  ok(p.creak === 0 && b.creak > 0,
     'a monocot column does not stick-slip, so a palm does not creak and an oak does');
}

//registerMaterial rebuilds an entry from scratch; it must not strip the emission half off a
//surface type a manifest happens to name.
{
  //⚠ Restored from a SNAPSHOT, not from retyped literals. This block mutates the shared table
  //that later assertions in this file read, and a hand-written restore would silently stop
  //matching the day someone retunes grass — leaving a failure in an unrelated test.
  const snap = JSON.parse(JSON.stringify(echoMaterials.MATERIALS.grass));
  echoMaterials.registerMaterial('grass', { absorption: { low: 0.9, mid: 0.9, high: 0.9 } });
  eq(JSON.stringify(echoMaterials.MATERIALS.grass.wind), JSON.stringify(snap.wind),
     'registerMaterial keeps the wind block it was not given');
  echoMaterials.registerMaterial('grass', snap);
  eq(JSON.stringify(echoMaterials.MATERIALS.grass), JSON.stringify(snap),
     'and the snapshot restores the row exactly, so later assertions see the table they expect');
}

//materialAcoustics (additive v2 block): the FULL ABRDF struct per material — absorption
//matches the frozen block, scattering/transmission resolve override → type → default.
{
  const mac = manifest.materialAcoustics;
  ok(!!mac, 'manifest carries materialAcoustics');
  eq(mac['meadow-grass'].absorption, manifest.materialAbsorption['meadow-grass'], 'materialAcoustics absorption == materialAbsorption');
  eq(mac['meadow-grass'].scattering, echoMaterials.MATERIALS.grass.scattering, 'grass scattering from the table');
  eq(mac['granite'].transmission, echoMaterials.MATERIALS.rock.transmission, 'rock transmission from the table');
  eq(mac['plain-dirt'].scattering, echoMaterials.MATERIALS.default.scattering, 'unset material → default scattering');
  //v2 nested override: explicit scattering + transmission survive resolveAcoustics.
  const custom = ALand.core.acoustics.resolveAcoustics({
    surfaceType: 'rock',
    acoustic: { absorption: { mid: 0.5 }, scattering: 0.9, transmission: { low: 0.4 } }
  });
  ok(custom.absorption.mid === 0.5 && custom.absorption.low === echoMaterials.MATERIALS.rock.low,
     'nested absorption override is partial (missing bands fall back to the type)');
  ok(custom.scattering === 0.9, 'scattering override wins');
  ok(custom.transmission.low === 0.4 && custom.transmission.mid === echoMaterials.MATERIALS.rock.transmission.mid,
     'transmission override is partial too');
  //deriveScattering: flat map → near-floor; strong relief → clearly rougher.
  const n = 16, flat = new Float32Array(n * n).fill(0.5);
  const bumpy = new Float32Array(n * n);
  for(let i = 0; i < n * n; i++) bumpy[i] = (i % 2) ? 1 : 0;   //checkerboard = max slope
  const sFlat = ALand.core.acoustics.deriveScattering(flat, n, 0.15, 0.25);
  const sBumpy = ALand.core.acoustics.deriveScattering(bumpy, n, 0.15, 0.25);
  ok(sFlat === 0.05, 'flat displacement → scattering floor (got ' + sFlat + ')');
  ok(sBumpy > sFlat + 0.3, 'strong relief → high scattering (got ' + sBumpy + ')');
  //The Rayleigh gate: relief DEPTH must matter on its own, not just slope. Doubling both
  //dispScale and tile leaves RMS slope identical (9.6 in each case) and doubles RMS
  //relief — so the band-blind formula this replaced returned 0.90 for both. If these two
  //ever come out equal again, the frequency gate has been lost.
  const shallow = ALand.core.acoustics.deriveScattering(bumpy, n, 0.15, 0.25);
  const deep    = ALand.core.acoustics.deriveScattering(bumpy, n, 0.30, 0.50);
  ok(deep > shallow,
     'same slope, deeper relief → more scattering (' + shallow + ' vs ' + deep + ')');
  //And the gate must actually bite at the bottom of the range rather than rounding away:
  //7.5 cm of relief is well under λ/8 = 17 cm at 250 Hz, so the mean over the rating
  //octaves has to land clear of the saturated 0.90 that slope alone would give.
  ok(shallow < 0.85,
     'centimetre relief cannot fully diffuse the low bands (got ' + shallow + ')');
  //Lockstep with TextureBuilder's derive.scattering_from_height, which mirrors this math
  //(see its docstring). Both round each band to 2dp before averaging, so these are exact.
  //These four cases pass NO cellM, so they pin the physics with no pre-filter in between.
  ok(sFlat === 0.05 && shallow === 0.76 && deep === 0.87,
     'scattering matches TextureBuilder to the last decimal');

  //--- THE TWO GRIDS -------------------------------------------------------------------
  //σ is measured at full resolution and slope on a `cellM` grid. Sharing one grid between
  //them was a real bug: it discarded most of the relief before the Rayleigh gate saw it,
  //and made σ vary with `tiling` — which is nonsense, since the gate depends only on
  //relief HEIGHT and knows nothing about lateral layout. Same LCG as TextureBuilder's
  //cross-language harness, so these numbers are checked against Python, not just pinned.
  const N = 64;
  const lcg = (function(){
    const f = new Float64Array(N * N);
    let s = 12345 >>> 0;
    for(let i = 0; i < N * N; i++){
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      f[i] = s / 4294967296;
    }
    for(let y = 0; y < N; y++)
      for(let x = 0; x < N; x++)
        f[y * N + x] = 0.5 * f[y * N + x]
                     + 0.5 * (0.5 + 0.5 * Math.sin(2 * Math.PI * x / N)
                                         * Math.cos(2 * Math.PI * y / N));
    return f;
  })();

  //The bug's signature: with the grids shared, these three came out DIFFERENT because the
  //pre-filter cell was derived from `tiling`. σ is a height; tiling is a layout.
  const t2  = ALand.core.acoustics.deriveScattering(lcg, N, 0.15, 2.0, 0.125);
  const t8  = ALand.core.acoustics.deriveScattering(lcg, N, 0.15, 8.0, 0.125);
  //Doubling the CELL must move slope (coarser measurement) but must not touch σ. If the
  //grids are ever re-shared, the ratio between these two changes and this fails.
  const c05 = ALand.core.acoustics.deriveScattering(lcg, N, 0.15, 2.0, 0.5);
  ok(c05 < t2, 'a coarser slope cell lowers scattering (' + c05 + ' vs ' + t2 + ')');
  ok(t8 > t2, 'the same relief over a bigger tile is a gentler slope (' + t8 + ' vs ' + t2 + ')');

  //Verified equal to TextureBuilder's Python to the last decimal, WITH the pre-filter
  //engaged — which is the case that matters, because it is the one the editor actually
  //runs. It is exact only because both sides box-average over an integer factor rather
  //than using a good resampler; see acoustics.js _alSlopeGrid for why that was chosen.
  ok(t2 === 0.14 && t8 === 0.32 && c05 === 0.11,
     'pre-filtered scattering matches TextureBuilder exactly (' + t2 + '/' + t8 + '/' + c05 + ')');

  //No cellM → no pre-filter at all, and a much steeper slope survives.
  const raw = ALand.core.acoustics.deriveScattering(lcg, N, 0.15, 2.0, null);
  ok(raw === 0.53, 'unfiltered slope is the source-resolution answer (got ' + raw + ')');
  ok(raw > t2 * 2, 'the slope pre-filter is doing real work (' + raw + ' vs ' + t2 + ')');
}

//No biome tags → biomeMap omitted (ecotope seam stays clean).
ok(manifest.biomeMap === undefined, 'biomeMap omitted when no material tags a biome');
ok(manifest.probeField === undefined, 'probeField omitted when no acoustic bake ran');

//probeField (baked acoustics header) rides through additively and echo still validates.
const withProbes = ALand.runtime.SoundscapeExport.build({
  bounds: { size: [512, 512], verticalRange: [0, 200] },
  emitters, soundAssets, materials,
  heightAt: (x, z) => 10,
  probeField: { url: 'soundscape-probes.bin', version: 2,
                bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 512, y: 200, z: 512 } },
                dims: { nx: 33, ny: 8, nz: 33 }, stride: 12,
                fields: ['rt60Low', 'rt60Mid', 'rt60High', 'preDelay', 'reverbGain', 'echoDensity',
                         'occLow', 'occMid', 'occHigh', 'arrivalX', 'arrivalY', 'arrivalZ'] }
});
ok(echoStreaming.validateManifest(withProbes).ok, 'echo validateManifest accepts manifest + probeField');
eq(withProbes.probeField.url, 'soundscape-probes.bin', 'probeField header carried verbatim');

//--- 2b: xform ops transform line-emitter POINTS (move/rotate fold + stack) --
//A line emitter IS its polyline: applyXform must carry the points through the same pivot
//math as the anchor, re-track the anchor to their midpoint, and keep vertical lift on
//yOffset (point y = terrain height at the node, untouched by planar transforms).
const lineLayer = { kind: 'sound', opLog: { ops: [
  { kind: 'place', payload: { instances: [
    { id: 'e-rot', assetId: 'river', emitterKind: 'line', x: 20, z: 0, yOffset: 1,
      points: [[10, 1, 0], [20, 2, 0], [30, 3, 0]] }
  ] } },
  { kind: 'xform', payload: { ids: ['e-rot'], dAngle: Math.PI / 2, pivotX: 0, pivotZ: 0, dy: 2 } },
  { kind: 'xform', payload: { ids: ['e-rot'], dx: 5, dz: -5 } }
] } };
const rot = ALand.runtime.layers.ObjectCompositor.fold(lineLayer)[0];
const near = (a, b) => Math.abs(a - b) < 1e-9;
ok(near(rot.points[0][0], 5) && near(rot.points[0][2], 5),  '90° orbit + move: [10,·,0] → [5,·,5]');
ok(near(rot.points[2][0], 5) && near(rot.points[2][2], 25), '90° orbit + move: [30,·,0] → [5,·,25]');
ok(near(rot.points[1][1], 2), 'point y (terrain height) unchanged by planar transforms');
ok(near(rot.x, 5) && near(rot.z, 15), 'anchor re-tracks the points midpoint');
ok(near(rot.yOffset, 3), 'dy lands on yOffset (the single vertical channel)');

//--- 2c: curve line emitters — Catmull-Rom densified at export ----------------
//curve:'curve' emitters store CONTROL points; export densifies them through core/curve so
//echo's LineEmitter (nearest-point playback) just receives more points — contract untouched.
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/curve.js'), 'utf8'))(ALand);
const curveLayer = { kind: 'sound', opLog: { ops: [
  { kind: 'place', payload: { instances: [
    { id: 'e-curve', assetId: 'river', emitterKind: 'line', x: 75, z: 25, yOffset: 2, curve: 'curve',
      points: [[0, 1, 0], [50, 2, 50], [100, 3, 0], [150, 4, 50]] }
  ] } }
] } };
const curveManifest = ALand.runtime.SoundscapeExport.build({
  bounds: { size: [512, 512], verticalRange: [0, 200] },
  emitters: ALand.runtime.layers.ObjectCompositor.fold(curveLayer),
  soundAssets, materials, heightAt: (x, z) => 10
});
ok(echoStreaming.validateManifest(curveManifest).ok, 'echo validateManifest accepts a curve-line manifest');
const ce = curveManifest.emitters.find(e => e.id === 'e-curve');
ok(ce && ce.points.length > 4, 'curve export densifies beyond the 4 control points (got ' + (ce && ce.points.length) + ')');
eq(ce.points[0], [0, 3, 0], 'curve start = first control point + yOffset');
eq(ce.points[ce.points.length - 1], [150, 6, 50], 'curve end = last control point + yOffset');
ok(ce.points.some(p => Math.abs(p[0] - 50) < 1e-6 && Math.abs(p[2] - 50) < 1e-6),
   'curve passes through the interior control points');
//echo's real factory builds a LineEmitter from the densified entry.
const echoEmitters = require(path.join(ECHO, 'src/js/core/emitters/Emitter.js'));
require(path.join(ECHO, 'src/js/core/emitters/LineEmitter.js'));
const le = echoEmitters.fromEntry(ce);
ok(le && le.kind === 'line' && le.points && le.points.length === ce.points.length,
   'echo fromEntry builds a LineEmitter carrying every densified point');
//Straight lines (no curve flag) still export their raw control points untouched.
ok(byId['e-line'].points.length === 2, 'straight line export keeps raw control points');

//--- 3: getMaterialMaskAt normalisation over a synthetic splat tile ----------
const tm = ALand.core.tileMath;
const proto = ALand.runtime.director.TerrainDirector.prototype;
const W = 4, H = 4, tileSize = 4;
const data = new Uint8ClampedArray(W * H * 4);
for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){ const i = (y * W + x) * 4; if(x < 2) data[i] = 255; else data[i + 1] = 255; }
const tile = { width: W, height: H, data, x: 0, y: 0, lod: 0, texture: {} };
const dir = {
  _ready: true, splatSource: { tileSize, maxLod: 0 }, splat2Source: null,
  splatCache: { get(id){ return id === tm.tileId(0, 0, 0) ? tile : null; } },
  //Legacy (pre-index-tile) map: one slot→material mapping for the whole world,
  //255 = unassigned. Maps with per-texel splatIdx tiles set splatIdxSource instead.
  _legacyIds: new Uint8Array([0, 1, 255, 255, 255, 255, 255, 255]),
  mapJson: { materials: [{ name: 'meadow-grass' }, { name: 'granite' }] },
  _ensureSplatCpu: proto._ensureSplatCpu
};
const b = tm.tileBounds(0, 0, 0, tileSize);
eq(proto.getMaterialMaskAt.call(dir, b.minX + 0.05, b.minZ + 0.05), { 'meadow-grass': 1 }, 'mask: left → grass');
const mid = proto.getMaterialMaskAt.call(dir, (b.minX + b.maxX) / 2, b.minZ + 0.05);
ok(Math.abs(mid['meadow-grass'] - 0.5) < 0.02 && Math.abs(mid['granite'] - 0.5) < 0.02, 'mask: boundary → 50/50 blend');
ok(proto.getMaterialMaskAt.call({ _ready: true, splatSource: null }, 0, 0) === null, 'mask: null when no splat');

//--- 4: audibleRadius — the editor's range-ring calibration ------------------
//Inverts echo's distanceGain (audio-math.js): the ring sits where gain falls to AUDIBLE_EPS.
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/objects/SoundLibrary.js'), 'utf8'))(ALand);
const AR = ALand.runtime.SoundLibrary.audibleRadius;
const EPS = ALand.runtime.SoundLibrary.AUDIBLE_EPS;
ok(Math.abs(AR({ gain: 1, refDistance: 1, maxDistance: 10000, distanceModel: 'inverse' }) - (1 / EPS)) < 1e-9,
   'inverse: unit clip audible to ref/eps metres');
eq(AR({ gain: 1, refDistance: 1, maxDistance: 30, distanceModel: 'inverse' }), 30, 'inverse: capped at maxDistance');
eq(AR({ gain: 1, refDistance: 1, maxDistance: 80, distanceModel: 'linear' }), 80, 'linear: silent exactly at maxDistance');
ok(AR({ gain: 0.01 }) === 0, 'sub-threshold clip → no ring');
ok(AR({ gain: 2, refDistance: 2, maxDistance: 10000, distanceModel: 'inverse' }, 0.5)
   === AR({ gain: 1, refDistance: 2, maxDistance: 10000, distanceModel: 'inverse' }),
   'volume trim folds into effective gain');
//Cross-check against echo's REAL distanceGain: at the ring the gain ≈ AUDIBLE_EPS.
const echoMath = require(path.join(ECHO, 'src/js/core/spatializer/audio-math.js'));
const cfg = { gain: 1, refDistance: 2, maxDistance: 10000, distanceModel: 'inverse' };
const ring = AR(cfg);
ok(Math.abs(cfg.gain * echoMath.distanceGain('inverse', ring, 2, 10000, 1) - EPS) < 1e-9,
   'ring radius lands where echo\'s distanceGain hits the audibility threshold');

//--- 5: the truth pass — things that were authored but never reached the runtime ---------
const SE = ALand.runtime.SoundscapeExport;

//5a. normalizeCondition: an untouched ConditionEditor must serialise to NOTHING, because
//echo reads a missing category as unconstrained. Emitting empty arrays would be noise.
//⚠ Keep this equal to AmbienceLibrary.defaultCondition(). It is not imported (AmbienceLibrary
//is not loaded in this file, and loading it to read one literal is more coupling than the check
//is worth), so it can drift — it already did once, when the wind gate's unit was settled as m/s
//and the default range went 0..40 to 0..20. It passes either way, because windEnabled is false
//and the wind is dropped whole, which is exactly why the drift is worth a note rather than a
//test: a fixture named UNTOUCHED that is not what the editor actually hands you is a lie that
//costs nothing here and misleads the next person to copy it.
const UNTOUCHED = { timeOfDay: [], weather: [], waterZone: [], windEnabled: false, windMin: 0, windMax: 20 };
ok(SE.normalizeCondition(UNTOUCHED) === null, 'condition: untouched editor → null (nothing constrained)');
ok(SE.normalizeCondition(null) === null, 'condition: absent → null');
eq(SE.normalizeCondition({ timeOfDay: ['Night'], weather: [] }), { timeOfDay: ['night'] },
   'condition: display strings lowercase to echo\'s vocabulary; empty categories drop');
eq(SE.normalizeCondition({ waterZone: ['Below water'] }), { waterZone: ['below'] },
   'condition: "Below water" → the "below" token');
eq(SE.normalizeCondition({ timeOfDay: [], windEnabled: true, windMin: 5, windMax: 30 }),
   { windEnabled: true, windMin: 5, windMax: 30 }, 'condition: enabled wind range survives alone');

//5b. …and echo's REAL matcher agrees with what we exported. This is the whole point of the
//pass: the block was authored, saved and undoable for months while meaning nothing.
const echoConditions = require(path.join(ECHO, 'src/js/core/conditions/Conditions.js'));
const nightOnly = SE.normalizeCondition({ timeOfDay: ['Night'] });
ok(echoConditions.matches(nightOnly, { timeOfDay: 'night' }) === true, 'echo: night-only matches at night');
ok(echoConditions.matches(nightOnly, { timeOfDay: 'day' }) === false, 'echo: night-only silent by day');
ok(echoConditions.matches(nightOnly, {}) === true, 'echo: unknown time is permissive (default)');
ok(echoConditions.matches(nightOnly, {}, { requireContext: true }) === false,
   'echo: requireContext makes an unreported category fail instead');
ok(echoConditions.matches(null, { timeOfDay: 'day' }) === true, 'echo: no condition → always audible');

//5c. dry: head-locked sources opt out of baked room acoustics, and it is stated in the
//manifest rather than left to a constructor default.
const dryClip = [{ id: 'c1', url: 'c1.ogg', config: { gain: 1, loop: true } }];
const dryMan = SE.build({
  bounds: { size: [128, 128] }, soundAssets: dryClip,
  emitters: [
    { id: 'e-l', assetId: 'c1', emitterKind: 'listener', x: 0, z: 0 },
    { id: 'e-p', assetId: 'c1', emitterKind: 'point', x: 1, z: 1 },
    { id: 'e-d', assetId: 'c1', emitterKind: 'point', x: 2, z: 2, dry: true }
  ]
});
const byIdM = {}; dryMan.emitters.forEach(e => { byIdM[e.id] = e; });
ok(byIdM['e-l'].dry === true, 'dry: listener emitters export dry');
ok(byIdM['e-p'].dry === undefined, 'dry: a plain point source stays wet (key absent)');
ok(byIdM['e-d'].dry === true, 'dry: an authored opt-out on a point source is carried');

//…and echo's REAL flag/exemption path honours it end to end.
const echoThread = require(path.join(ECHO, 'src/js/core/thread/schema.js'));
require(path.join(ECHO, 'src/js/core/emitters/PointEmitter.js'));
require(path.join(ECHO, 'src/js/core/emitters/ListenerAttachedEmitter.js'));
ok((echoEmitters.fromEntry(byIdM['e-l']).flags() & echoThread.FLAG_DRY) !== 0,
   'echo: exported listener entry sets FLAG_DRY');
ok((echoEmitters.fromEntry(byIdM['e-p']).flags() & echoThread.FLAG_DRY) === 0,
   'echo: exported point entry does not');

//5d. assets[].gain: written by us, and now actually READ by echo (it was silently dropped,
//while the editor's audition folded it locally — so editor and game disagreed on loudness).
const gainAssets = [{ id: 'g1', url: 'g.ogg', config: { gain: 0.25 } }];
const gainMan = SE.build({ bounds: { size: [64, 64] }, soundAssets: gainAssets,
  emitters: [{ id: 'e1', assetId: 'g1', emitterKind: 'point', x: 0, z: 0, volume: 0.5 }] });
eq(gainMan.assets[0].gain, 0.25, 'gain: per-clip loudness reaches the manifest');
const gIndex = echoStreaming.indexAssets(gainMan);
ok(Math.abs(echoStreaming.assetVolume(gainMan.emitters[0], gIndex) - 0.125) < 1e-9,
   'echo: emitter trim × clip gain (0.5 × 0.25) — one definition, both consumers');
ok(echoStreaming.assetVolume({ assetId: 'nope' }, gIndex) === 1, 'echo: unknown asset → unity, not NaN');

//5e. selectActive gates on conditions, so a non-matching emitter never even spawns.
const condMan = SE.build({ bounds: { size: [64, 64] }, soundAssets: dryClip, emitters: [
  { id: 'day', assetId: 'c1', emitterKind: 'point', x: 0, z: 0, condition: { timeOfDay: ['Day'] } },
  { id: 'any', assetId: 'c1', emitterKind: 'point', x: 0, z: 0 }
] });
const at = { x: 0, y: 0, z: 0 };
eq(echoStreaming.selectActive(condMan.emitters, at, 100, { timeOfDay: 'night' }).map(e => e.id),
   ['any'], 'echo: a day-only emitter is not active at night');
eq(echoStreaming.selectActive(condMan.emitters, at, 100, { timeOfDay: 'day' }).map(e => e.id).sort(),
   ['any', 'day'], 'echo: …and is active by day');
eq(echoStreaming.selectActive(condMan.emitters, at, 100).map(e => e.id).sort(),
   ['any', 'day'], 'echo: no ctx → conditions ignored entirely (back-compat)');

//--- 6: object acoustics — every object used to bake as the neutral default -------------
const OL = {}; OL.core = ALand.core;
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/objects/ObjectLibrary.js'), 'utf8'))(ALand);
const acousticsOf = ALand.runtime.ObjectLibrary.acousticsOf;
const DEFAULT_ABS = ALand.core.acoustics.TABLE['default'];
eq(acousticsOf({}).absorption, ALand.core.acoustics.resolve({}),
   'objects: unset config resolves to the default row — existing bakes unchanged');
eq(acousticsOf(undefined).absorption.mid, DEFAULT_ABS.mid, 'objects: missing config is safe');
ok(acousticsOf({ acousticMode: 'none' }) === null,
   'objects: transparent returns null — the caller must not voxelize it at all');
ok(acousticsOf({ acousticMode: 'surface', surfaceType: 'wood' }).transmission.low > 0.2,
   'objects: a wooden asset leaks bass (the thin-wall case)');
ok(acousticsOf({ acousticMode: 'surface', surfaceType: 'stone' }).transmission.low === 0,
   'objects: a stone asset does not');
ok(acousticsOf({ surfaceType: 'foliage' }).scattering > 0.7,
   'objects: foliage diffuses (mode defaults to surface)');
ok(acousticsOf({ acousticMode: 'custom', acoustic: { scattering: 0.9 } }).scattering === 0.9,
   'objects: custom mode honours an explicit override');

//--- 7: trigger fan-out — periodic emitters become ecotope pools, not emitters ------------
{
  const clip = [{ id: 'chirp', url: 'chirp.ogg', config: { gain: 1, loop: true } }];
  const man = SE.build({
    bounds: { size: [512, 512] }, soundAssets: clip,
    heightAt: () => 12,
    emitters: [
      { id: 'steady', assetId: 'chirp', emitterKind: 'point', x: 10, z: 10 },
      { id: 'bird', assetId: 'chirp', emitterKind: 'point', x: 200, z: 300,
        trigger: { mode: 'interval', minInterval: 3, maxInterval: 9, probability: 0.8,
                   jitterR: [2, 7], jitterY: [0, 20], pitchVar: [0.9, 1.1] } }
    ]
  });

  //THE FAN-OUT: one authored thing, two destinations.
  eq(man.emitters.map(e => e.id), ['steady'], 'fan-out: only the continuous emitter is in emitters[]');
  ok(Array.isArray(man.ecotope) && man.ecotope.length === 1, 'fan-out: the periodic one became a pool');
  ok(SE.isIntervalEmitter({ trigger: { mode: 'interval' } }) === true, 'isIntervalEmitter detects it');
  ok(SE.isIntervalEmitter({ trigger: { mode: 'loop' } }) === false, '…and a continuous one is not');

  const pool = man.ecotope[0];
  eq(pool.position, [200, 12, 300], 'pool sits at the authored position, on the ground');
  eq(pool.spawn.anchor, 'point', 'pool scatters around ITSELF, not the listener');
  eq(pool.spawn.minInterval, 3, 'interval carried');
  eq(pool.spawn.maxInterval, 9, '…both ends');
  eq(pool.spawn.probability, 0.8, 'probability carried');
  eq(pool.spawn.scatter, [2, 7], 'jitter radius → spawn.scatter');
  eq(pool.spawn.elevation, [0, 20], 'height jitter → spawn.elevation');
  eq(pool.entries[0].pitch, [0.9, 1.1], 'pitch variation → entry.pitch');
  eq(pool.entries[0].assetId, 'chirp', 'pool plays the authored clip');

  //Still a manifest echo accepts.
  const v = echoStreaming.validateManifest(man);
  ok(v.ok, 'manifest with an ecotope block still validates: ' + (v.error || ''));

  //CROSS-VALIDATION: drive the exported pool through echo's REAL EcotopeEngine and assert
  //the spawns land where the author said they would. This is the assertion that would catch
  //a field-name drift between the two repos — the pattern the validateManifest check uses.
  const echoEcotope = require(path.join(ECHO, 'src/js/core/ecotope/EcotopeEngine.js'));
  const eng = new echoEcotope.EcotopeEngine({ rng: () => 0 });
  eng.addPool(JSON.parse(JSON.stringify(pool)));   //exactly what would ship
  const spawns = eng.tick(10, { listener: { position: { x: 0, y: 0, z: 0 } } });
  ok(spawns.length === 1, 'echo fires the exported pool');
  const d = Math.hypot(spawns[0].position.x - 200, spawns[0].position.z - 300);
  ok(d >= 2 - 1e-6 && d <= 7 + 1e-6,
     'echo scatters it within the AUTHORED jitter ring (got ' + d.toFixed(2) + 'm, wanted 2–7m)');
  ok(Math.hypot(spawns[0].position.x, spawns[0].position.z) > 100,
     '…around the emitter, not around the listener at the origin');
  eq(spawns[0].assetId, 'chirp', 'and plays the right clip');

  //A periodic emitter with conditions puts them where the pool schema expects them.
  const nightMan = SE.build({
    bounds: { size: [512, 512] }, soundAssets: clip, heightAt: () => 0,
    emitters: [{ id: 'owl', assetId: 'chirp', emitterKind: 'point', x: 0, z: 0,
                 condition: { timeOfDay: ['Night'] },
                 trigger: { mode: 'interval', minInterval: 5, maxInterval: 20 } }]
  });
  eq(nightMan.ecotope[0].timeOfDay, ['night'], 'pool conditions ride the top level, lowercased');
}

//--- 8: live streams (internet radio) as clips --------------------------------------------
{
  const SL = ALand.runtime.SoundLibrary;
  const lib = new SL();

  const s = lib.addStream({ url: 'https://example.org/radio/stream.mp3' });
  ok(!!s, 'addStream creates a clip');
  eq(s.kind, 'Stream', 'marked as a stream, not an import');
  eq(s.config.stream, true, 'the stream flag lives on the CONFIG (i.e. the asset)');
  eq(s.config.loop, false, 'a broadcast does not loop — it just continues');
  ok(s.file === null && s.duration === null, 'no file, no duration: a broadcast has no length');
  eq(s.name, 'stream', 'a readable default name is derived from the URL');
  ok(lib.addStream({ url: '   ' }) === null, 'a blank URL is rejected');

  //The range ring still works — it is derived from config, never from decoded audio.
  ok(SL.audibleRadius(s.config) > 0, 'a stream still has an audible range ring');

  //It exports as an ordinary asset PLUS the flag, so any emitter kind can reference it with
  //no emitter-schema change at all. That is the whole design.
  const man = SE.build({
    bounds: { size: [256, 256] }, soundAssets: [s], heightAt: () => 0,
    emitters: [
      { id: 'radio', assetId: s.id, emitterKind: 'point', x: 10, z: 10 },
      { id: 'wire',  assetId: s.id, emitterKind: 'line', x: 0, z: 0, points: [[0, 0, 0], [50, 0, 0]] }
    ]
  });
  eq(man.assets[0].stream, true, 'the manifest carries stream:true');
  ok(man.assets[0].url.indexOf('http') === 0, 'and the URL, not a file name');
  eq(man.emitters.map(e => e.kind).sort(), ['line', 'point'],
     'a point AND a line source can both point at a radio — no emitter change needed');
  ok(man.emitters.every(e => e.stream === undefined),
     'the flag is NOT duplicated onto emitters — one place, on the asset');
  ok(echoStreaming.validateManifest(man).ok, 'a manifest with a stream asset still validates');

  //A non-stream clip must not gain the flag.
  const plain = SE.build({ bounds: { size: [64, 64] },
    soundAssets: [{ id: 'c', url: 'c.ogg', config: { gain: 1 } }], emitters: [] });
  ok(plain.assets[0].stream === undefined, 'ordinary clips are unaffected');

  //--- relaying a station through your own server ------------------------------------------
  //Public radio endpoints essentially never send Access-Control-Allow-Origin, so Web Audio
  //taints them and renders SILENCE. The durable answer is a relay you control; it has to
  //travel WITH the project, or a build ships the station's own address and is quiet.
  const RAW = 'http://ocrstream.rainwave.cc:8000/ocremix.mp3';
  const S = SL.streamUrlFor;
  eq(S(RAW, null), RAW, 'no relay configured → the raw url, unchanged');
  eq(S(RAW, '/radio?url={url}'), '/radio?url=' + encodeURIComponent(RAW),
     '{url} template substitutes, URI-encoded');
  eq(S(RAW, 'https://game.example/relay/'), 'https://game.example/relay/' + encodeURIComponent(RAW),
     'a trailing-slash prefix appends the encoded url');
  eq(S(RAW, 'https://game.example/relay?u='), 'https://game.example/relay?u=' + encodeURIComponent(RAW),
     '…as does a trailing = ');
  eq(S(RAW, '/radio/ocremix'), '/radio/ocremix',
     'a relay with no separator IS the endpoint — nothing is appended');
  eq(S('', '/radio/{url}'), '', 'no url → nothing to relay');

  //And the configured relay is what SHIPS, which is the whole point.
  const relayed = lib.addStream({ url: RAW, proxy: '/radio?url={url}' });
  eq(relayed.config.proxy, '/radio?url={url}', 'the relay is stored on the clip');
  const shipped = SE.build({
    bounds: { size: [64, 64] }, soundAssets: [relayed], emitters: [],
    //Mirrors save.js's exportSoundscape: streams resolve through their relay.
    assetUrl: (a) => (a.config && a.config.stream)
      ? SL.streamUrlFor(a.url, a.config.proxy) : (a.url || a.id)
  });
  eq(shipped.assets[0].url, '/radio?url=' + encodeURIComponent(RAW),
     'the manifest carries YOUR relay, not the station — otherwise the build is silent');
  eq(shipped.assets[0].stream, true, 'still flagged as a stream');
}

//--- BED LAYERS: mix vs sequence -------------------------------------------------------------
//One bed is one LAYER now (it used to be an instance sharing a `sound` layer). `playback`
//is the whole ambience/music split: 'mix' plays every track at once, 'sequence' plays them
//one at a time.
{
  const clips = [
    { id: 'wind',  url: 'wind.ogg',  config: { gain: 1, loop: true } },
    { id: 'birds', url: 'birds.ogg', config: { gain: 1, loop: true } }
  ];
  const bedLayer = (params) => ({ id: 'bed-1', name: 'Forest', params: Object.assign({
    maskId: 4, acoustics: false, playback: 'mix', bedRadius: 3, featherM: 12,
    tracks: [{ assetId: 'wind' }, { assetId: 'birds' }]
  }, params || {}) });

  //THE REGRESSION GUARD. A migrated world must export byte-identically to the bed INSTANCE it
  //came from, or every existing bake drifts under the restructure. This is the exact manifest
  //the old `_alBedEntries(inst, …)` produced for the equivalent bed.
  {
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [], beds: [bedLayer()] });
    eq(m.emitters, [
      { id: 'bed-1:0', kind: 'area', assetId: 'wind',  maskId: 4, bedRadius: 3, loop: true, dry: true },
      { id: 'bed-1:1', kind: 'area', assetId: 'birds', maskId: 4, bedRadius: 3, loop: true, dry: true }
    ], 'a mix bed is still N area emitters on one mask, unchanged');
    ok(m.playlists === undefined, 'a mix bed emits no playlists[] entry');
  }

  //A MIX BED ALWAYS LOOPS, whatever the clip says. `playback:'mix'` is defined as "every
  //track plays at once, looping"; the clip's own loop flag answers a different question (how
  //a PLACED emitter uses it — a one-shot bird call vs a looping river). Folding that in meant
  //a clip marked one-shot turned a painted region into a single play-through and then silence
  //forever, while coverage, gain, voice and master all read perfectly healthy — because it
  //really had played. Found by ear, invisible in review; hence this guard.
  {
    const oneShot = [{ id: 'wind', url: 'wind.ogg', config: { gain: 1, loop: false } }];
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: oneShot, emitters: [],
                         beds: [bedLayer({ tracks: [{ assetId: 'wind' }] })] });
    eq(m.emitters[0].loop, true, 'a one-shot clip still loops as a bed');
  }

  //"Those with acoustics might want directionality" — the toggle is the ONLY difference.
  {
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                         beds: [bedLayer({ acoustics: true })] });
    ok(m.emitters.every(e => e.dry === false), 'acoustics:true makes the bed wet (room + arrival)');
  }

  //Music: one track at a time, following the listener, fading between.
  {
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                         beds: [bedLayer({ playback: 'sequence', order: 'shuffle', crossfadeSec: 4 })] });
    ok(m.emitters.length === 0, 'a sequenced bed produces NO area emitters');
    ok(m.playlists.length === 1, '…it produces one playlists[] entry instead');
    const p = m.playlists[0];
    eq([p.maskId, p.order, p.crossfadeSec, p.dry], [4, 'shuffle', 4, true], 'playlist carries its authoring');
    eq(p.tracks.map(t => t.assetId), ['wind', 'birds'], 'tracks in authored order');
  }

  //A stream track needs advanceAfterSec or the playlist pins on it forever — the field must
  //survive export or echo can never advance past a radio.
  {
    const withRadio = bedLayer({ playback: 'sequence',
      tracks: [{ assetId: 'wind', advanceAfterSec: 30 }, { assetId: 'birds' }] });
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [], beds: [withRadio] });
    eq(m.playlists[0].tracks[0].advanceAfterSec, 30, 'advanceAfterSec rides the track');
    ok(m.playlists[0].tracks[1].advanceAfterSec === undefined, 'and is omitted when unset');
  }

  //Unresolved clips are skipped in both modes, exactly as they always were for emitters.
  {
    const ghost = bedLayer({ tracks: [{ assetId: 'wind' }, { assetId: 'missing' }] });
    const mix = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [], beds: [ghost] });
    eq(mix.emitters.length, 1, 'mix: an unresolved clip is skipped, not exported broken');
    const seq = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                           beds: [Object.assign({}, ghost, { params: Object.assign({}, ghost.params, { playback: 'sequence' }) })] });
    eq(seq.playlists[0].tracks.length, 1, 'sequence: likewise');
  }

  //An empty bed is silent, never a malformed manifest.
  {
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                         beds: [bedLayer({ tracks: [] })] });
    eq(m.emitters.length, 0, 'no tracks ⇒ nothing to play');
    ok(m.playlists === undefined, 'and no empty playlist entry');
    ok(echoStreaming.validateManifest(m).ok, 'still a manifest echo accepts');
  }

  //A bed with no maskId is unpainted and must not reach the manifest at all — it would
  //sample a region that does not exist.
  {
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                         beds: [{ id: 'x', params: { playback: 'mix', tracks: [{ assetId: 'wind' }] } }] });
    eq(m.emitters.length, 0, 'a bed with no mask is skipped');
  }

  //The whole manifest still passes echo's REAL validator with playlists present (additive).
  {
    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                         beds: [bedLayer({ playback: 'sequence' })] });
    ok(echoStreaming.validateManifest(m).ok, 'playlists[] is additive — an older reader still accepts the manifest');
  }

  //ENDLESS AUDIO. `synth` names how a track is made to run forever without repeating. It is
  //written ONLY when asked for, because a bed that synthesises nothing has to keep exporting
  //the exact bytes it always did — that is the migration guarantee at the top of this block.
  {
    const plain = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [], beds: [bedLayer()] });
    ok(plain.emitters.every(e => e.synth === undefined), 'no synth key on an ordinary bed');

    const syn = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                           beds: [bedLayer({ tracks: [{ assetId: 'wind', synth: 'grain' },
                                                      { assetId: 'birds' }] })] });
    eq(syn.emitters[0].synth, 'grain', 'a synthesised track carries its mode');
    ok(syn.emitters[1].synth === undefined, 'and its neighbour is untouched');

    const seqSyn = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [],
                              beds: [bedLayer({ playback: 'sequence',
                                                tracks: [{ assetId: 'wind', synth: 'stat' }] })] });
    eq(seqSyn.playlists[0].tracks[0].synth, 'stat', 'and it survives the sequence path too');
  }

  //textures[]: the descriptors themselves live in sidecars; the manifest only points at them.
  //Additive, and absent entirely when nothing asked to synthesise.
  {
    const none = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [], beds: [bedLayer()] });
    ok(none.textures === undefined, 'no textures[] when nothing synthesises');

    const m = SE.build({ bounds: { size: [512, 512] }, soundAssets: clips, emitters: [], beds: [bedLayer()],
                         textures: [{ assetId: 'wind', kind: 'grain', url: 'soundscape-textures/wind.grain.json' }] });
    eq(m.textures.length, 1, 'textures[] carries one entry per analysed clip');
    ok(echoStreaming.validateManifest(m).ok, 'and is additive — an older reader still accepts the manifest');
  }
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
