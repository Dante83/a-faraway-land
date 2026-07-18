//check-roundtrip — a live noise layer persists as its op alone (params, not grids):
//layers.json round-trips the payload byte-faithfully, and fieldId derived from the
//reloaded payload matches the original — so a reloaded project regenerates the
//exact same grid from the exact same cache key.
const fs = require('fs');
const path = require('path');
const { ROOT, check, finish } = require('./common.js');

const FILES = [
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerMask.js',
  'src/js/runtime/layers/Layer.js',
  'src/js/runtime/layers/LayerStack.js',
  'src/js/runtime/terrain/NoiseField.js'
];
const ALand = {};
for(const f of FILES){
  new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
}
const L = ALand.runtime.layers;
const NF = ALand.runtime.terrain.NoiseField;

const payload = { noiseUid: 'nu-7', type: 'volcanic', seed: 4242,
                  params: NF.defaults('volcanic'), resolution: 1024, worldX: 4096, worldZ: 4096 };
const op = L.Operation({ layerId: 'lyr-n', kind: 'noise', toolId: 'noise-gen', payload });

const layer = L.Layer({ id: 'lyr-n', name: 'Noise', kind: 'terrain', chunk: 'terrain' });
layer.opLog.append(op);

//Through the real serialize path (what layers.json holds), through JSON text, back.
const json = JSON.parse(JSON.stringify(L.serializeLayer(layer)));
const ops2 = json.opLog;
check(ops2.length === 1 && ops2[0].kind === 'noise', 'noise op survives serializeLayer');
check(JSON.stringify(ops2[0].payload) === JSON.stringify(payload), 'payload round-trips byte-faithfully');
check(NF.fieldId(ops2[0].payload, 220) === NF.fieldId(payload, 220), 'fieldId identical after reload');

//And the label the history panel shows.
check(L.opLabel(ops2[0]) === 'Noise · volcanic', 'history label', L.opLabel(ops2[0]));
const flat = L.Operation({ kind: 'bake', payload: { bakeId: 'g', noiseUid: 'nu-7', resolution: 2048 } });
check(L.opLabel(flat) === 'Noise (flattened) · 2048²', 'flattened label', L.opLabel(flat));

finish();
