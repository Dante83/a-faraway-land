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
  });
  ok(!missing && locked, 'acoustics TABLE mirrors echo MATERIALS across absorption+scattering+transmission');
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

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
