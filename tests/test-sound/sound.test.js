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

//materialAbsorption: matches echo's OWN table for the surface types (byte-identical mirror),
//partial override respected, unset → default.
eq(manifest.materialAbsorption['meadow-grass'], echoMaterials.MATERIALS.grass, 'grass absorption == echo table');
eq(manifest.materialAbsorption['granite'].mid, 0.02, 'rock override mid respected');
eq(manifest.materialAbsorption['granite'].low, echoMaterials.MATERIALS.rock.low, 'rock override keeps table low');
eq(manifest.materialAbsorption['plain-dirt'], echoMaterials.MATERIALS.default, 'unset material → default absorption');

//No biome tags → biomeMap omitted (ecotope seam stays clean).
ok(manifest.biomeMap === undefined, 'biomeMap omitted when no material tags a biome');
ok(manifest.probeField === undefined, 'probeField omitted when no acoustic bake ran');

//probeField (baked acoustics header) rides through additively and echo still validates.
const withProbes = ALand.runtime.SoundscapeExport.build({
  bounds: { size: [512, 512], verticalRange: [0, 200] },
  emitters, soundAssets, materials,
  heightAt: (x, z) => 10,
  probeField: { url: 'soundscape-probes.bin', version: 1,
                bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 512, y: 200, z: 512 } },
                dims: { nx: 33, ny: 8, nz: 33 }, stride: 8,
                fields: ['rt60', 'preDelay', 'reverbGain', 'lpfCutoff', 'occlusion', 'arrivalX', 'arrivalY', 'arrivalZ'] }
});
ok(echoStreaming.validateManifest(withProbes).ok, 'echo validateManifest accepts manifest + probeField');
eq(withProbes.probeField.url, 'soundscape-probes.bin', 'probeField header carried verbatim');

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
  _channelLayers: { r: 0, g: 1, b: -1, a: -1, r2: -1, g2: -1, b2: -1, a2: -1 },
  mapJson: { materials: [{ name: 'meadow-grass' }, { name: 'granite' }] },
  _ensureSplatCpu: proto._ensureSplatCpu
};
const b = tm.tileBounds(0, 0, 0, tileSize);
eq(proto.getMaterialMaskAt.call(dir, b.minX + 0.05, b.minZ + 0.05), { 'meadow-grass': 1 }, 'mask: left → grass');
const mid = proto.getMaterialMaskAt.call(dir, (b.minX + b.maxX) / 2, b.minZ + 0.05);
ok(Math.abs(mid['meadow-grass'] - 0.5) < 0.02 && Math.abs(mid['granite'] - 0.5) < 0.02, 'mask: boundary → 50/50 blend');
ok(proto.getMaterialMaskAt.call({ _ready: true, splatSource: null }, 0, 0) === null, 'mask: null when no splat');

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
