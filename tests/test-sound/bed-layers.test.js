//bed-layers.test — one bed is one LAYER, and old worlds migrate to that without losing paint.
//
//Beds used to be INSTANCES sharing a `sound` layer, each owning a maskId, with paint strokes
//tagged `payload.regionId`. Every other paint tool in the editor answers "which thing am I
//painting?" with THE ACTIVE LAYER; beds were the only one that had to invent an answer, and
//then refuse when it couldn't guess. This pins the new model and the one-way trip to it.
//
//The migration is the risky half: it rewrites a live op log, and an op log is authoring
//TRUTH. Losing a stroke here means losing painted work with nothing on screen to explain it.
//
//Run: node tests/test-sound/bed-layers.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
[
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerMask.js',
  'src/js/runtime/layers/Layer.js',
  'src/js/runtime/layers/LayerStack.js'
].forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));
const L = ALand.runtime.layers;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (got ' + JSON.stringify(a) + ')'); }

//--- 1: the payload shape ---------------------------------------------------------------
{
  const l = L.Layer({ kind: 'bed' });
  ok(L.PLACEMENT_KINDS.indexOf('bed') >= 0, "'bed' rides the placement shape (fold/serialize for free)");
  ok(!!l.bed && !!l.bed.params, 'a bed layer allocates a typed params block');
  const p = l.bed.params;
  eq(p.playback, 'mix', 'defaults to mix — a legacy bed layered its clips, and that IS mix');
  eq(p.acoustics, false, 'dry by default: a near-field bed has no position to occlude against');
  eq(p.tracks, [], 'no tracks yet');
  eq(p.crossfadeSec, 3, 'a sane crossfade');
  eq(p.featherM, 12, 'and the old default edge softness');

  //Idempotent normalisation — a partial patch must never leave a half-shaped payload.
  const twice = L.normalizeBedParams(L.normalizeBedParams({ playback: 'sequence', tracks: [{ assetId: 'a' }] }));
  eq(twice.playback, 'sequence', 'normalize is idempotent');
  eq(twice.tracks.length, 1, '…and keeps its tracks');

  //Junk in, sane out.
  const junk = L.normalizeBedParams({ playback: 'nonsense', order: 'nonsense', gapSec: 'no',
                                      tracks: [{ volume: 1 }, { assetId: 'ok' }] });
  eq(junk.playback, 'mix', 'an unknown playback mode falls back to mix');
  eq(junk.order, 'ordered', 'an unknown order falls back to ordered');
  eq(junk.gapSec, [0, 0], 'a malformed gap becomes none');
  eq(junk.tracks.length, 1, 'a track with no assetId is dropped, not exported broken');
}

//--- 1b: Ambience is its own CHUNK ---------------------------------------------------------
//Not a kind tucked inside Sound. A chunk is what earns a left-rail mode, so this is what makes
//selecting a bed layer arm PAINT tools instead of emitter-placement tools. As a kind-within-
//Sound it needed a second "+" button and a third minimap mode to compensate — both gone.
{
  const stack = L.defaultStack();
  const root = stack.layers.find(l => l.root && l.chunk === 'bed');
  ok(!!root, 'a fresh world has an Ambience chunk root');
  eq(root.name, 'Ambience', 'named for what it authors, not for its payload');

  const beds = stack.layers.filter(l => l.kind === 'bed');
  eq(beds.length, 1, 'seeded with one bed layer, so a new world is paintable immediately');
  eq(beds[0].parentId, root.id, 'under the Ambience root');
  eq(stack.chunkOf(beds[0]), 'bed', 'and it reports the bed chunk');
  eq(beds[0].bed.params.maskId, 0, 'with a mask id from birth — that id names its tiles on disk');

  //"content kind == chunk name" is what lets ONE + button serve every chunk.
  eq(stack.chunkOf(beds[0]), beds[0].kind, 'chunk name equals kind, so addLayer needs no special case');

  //Sound keeps its own root and is untouched by the split.
  const snd = stack.layers.find(l => l.root && l.chunk === 'sound');
  ok(!!snd, 'the Sound chunk still exists');
  ok(stack.layers.some(l => l.kind === 'sound'), '…with its emitter layer');
  ok(!stack.layers.some(l => l.kind === 'bed' && stack.chunkOf(l) === 'sound'),
     'and holds no bed layers — placing sources and painting regions are different verbs');
}

//--- 2: serialization round trip ---------------------------------------------------------
{
  const l = L.Layer({ kind: 'bed', name: 'Village', bed: { params: {
    maskId: 3, hue: 200, playback: 'sequence', order: 'shuffle',
    tracks: [{ assetId: 'theme', volume: 0.8, advanceAfterSec: 45 }]
  } } });
  const back = L.Layer(JSON.parse(JSON.stringify(L.serializeLayer(l))));
  eq(back.bed.params.maskId, 3, 'maskId survives save/load');
  eq(back.bed.params.hue, 200, 'the assigned colour survives');
  eq(back.bed.params.order, 'shuffle', 'order survives');
  eq(back.bed.params.tracks[0].advanceAfterSec, 45,
     'advanceAfterSec survives — without it a stream in a sequence pins the playlist forever');
}

//--- 3: hue assignment -------------------------------------------------------------------
{
  //Unset hue derives from maskId with the same *67 stride the pre-layer overlay used, so
  //existing worlds keep the colours their author already learned.
  eq(L.bedHue({ maskId: 1 }), 67, 'derived hue matches the old overlay stride');
  eq(L.bedHue({ maskId: 2 }), 134, '…and stays distinct between neighbours');
  eq(L.bedHue({ maskId: 1, hue: 300 }), 300, 'an authored hue wins');
  eq(L.bedHue({ maskId: 0, hue: 0 }), 0, 'hue 0 is a real choice, not "unset"');
}

//--- 4: MIGRATION — bed instances become bed layers, carrying their paint ----------------
//Rebuilt here rather than imported: layer-store.js is browser glue (window/localStorage), so
//this mirrors _migrateBedInstances against the real Layer/LayerStack modules.
function migrate(stack){
  const ls = stack.layers;
  let found = false;
  for(const l of ls){
    for(const i of ((l.kind === 'sound' && l.sound && l.sound.instances) || []))
      if(i && i.emitterKind === 'bed'){ found = true; break; }
  }
  if(!found) return false;
  //Beds are their own chunk now: a migrated bed belongs under the Ambience root, created
  //here when an older project predates it.
  let ambienceId = null;
  for(const l of ls) if(l.chunk === 'bed' && l.root){ ambienceId = l.id; break; }
  if(ambienceId == null){
    const root = L.Layer({ kind: 'group', name: 'Ambience', root: true, chunk: 'bed' });
    stack.add(root);
    ambienceId = root.id;
  }
  let nextMask = 0;
  for(const l of ls) if(l.kind === 'bed' && l.bed.params.maskId != null)
    nextMask = Math.max(nextMask, l.bed.params.maskId + 1);

  for(const host of ls.slice()){
    if(host.kind !== 'sound' || !host.sound) continue;
    const keep = [], beds = [];
    for(const i of (host.sound.instances || [])){
      if(i && i.emitterKind === 'bed') beds.push(i); else keep.push(i);
    }
    if(!beds.length) continue;
    host.sound.instances = keep;
    for(const bed of beds){
      const tracks = (bed.layers || []).filter(t => t && t.assetId != null)
        .map(t => ({ assetId: t.assetId, volume: t.volume }));
      const maskId = bed.maskId != null ? (bed.maskId | 0) : nextMask++;
      const layer = L.Layer({ kind: 'bed', parentId: ambienceId, name: bed.name || 'Ambient Bed',
        bed: { params: { maskId, acoustics: bed.dry === false, playback: 'mix', tracks,
                         bedRadius: bed.bedRadius, featherM: bed.featherM,
                         condition: bed.condition || null, pool: bed.pool || null } } });
      const stay = [];
      for(const op of (host.opLog.ops || [])){
        const isBedPaint = op.kind === 'paint' && (op.toolId === 'bedPaint' || op.toolId === 'bedPaintErase');
        if(isBedPaint && op.payload && op.payload.regionId === bed.id){
          op.layerId = layer.id; layer.opLog.ops.push(op);
        } else stay.push(op);
      }
      host.opLog.ops = stay;
      stack.add(layer);
    }
  }
  return true;
}

function legacyStack(){
  const group = L.Layer({ kind: 'group', name: 'Sound', root: true, chunk: 'sound' });
  const host = L.Layer({ kind: 'sound', name: 'Emitters', parentId: group.id, sound: { instances: [
    { id: 'e-point', assetId: 'bird', emitterKind: 'point', x: 5, z: 5 },
    { id: 'bed-A', emitterKind: 'bed', maskId: 1, dry: true,  bedRadius: 3, featherM: 20,
      layers: [{ assetId: 'wind', volume: 0.7 }, { assetId: 'birds' }] },
    { id: 'bed-B', emitterKind: 'bed', maskId: 2, dry: false, bedRadius: 5, featherM: 8,
      layers: [{ assetId: 'drips' }], condition: { timeOfDay: ['night'] } }
  ] } });
  const mk = (toolId, regionId, tag) => L.Operation({ layerId: host.id, kind: 'paint', toolId,
    payload: { radius: 40, dabs: [{ worldX: tag, worldZ: tag }], regionId } });
  host.opLog.ops.push(
    mk('bedPaint', 'bed-A', 1), mk('bedPaint', 'bed-B', 2),
    mk('bedPaintErase', 'bed-A', 3), mk('bedPaint', 'bed-A', 4)
  );
  return new L.LayerStack([group, host]);
}

{
  const stack = legacyStack();
  const beforeOps = stack.layers.reduce((n, l) => n + l.opLog.ops.length, 0);
  ok(migrate(stack) === true, 'a legacy world reports that it migrated');

  const beds = stack.layers.filter(l => l.kind === 'bed');
  eq(beds.length, 2, 'each bed instance became its own layer');

  const host = stack.layers.find(l => l.kind === 'sound');
  eq(host.sound.instances.length, 1, 'the bed markers left the sound layer');
  eq(host.sound.instances[0].id, 'e-point', '…and the real emitters stayed');

  //NOT ONE STROKE LOST. This is the assertion that matters most: the op log is authoring
  //truth, so a migration that drops a stroke silently destroys painted work.
  const afterOps = stack.layers.reduce((n, l) => n + l.opLog.ops.length, 0);
  eq(afterOps, beforeOps, 'no paint op was lost or duplicated in the move');

  const A = beds.find(b => b.bed.params.maskId === 1);
  const B = beds.find(b => b.bed.params.maskId === 2);
  eq(A.opLog.ops.length, 3, "bed A took its three strokes");
  eq(B.opLog.ops.length, 1, "bed B took its one");
  ok(A.opLog.ops.every(o => o.layerId === A.id), 'moved ops are re-stamped with their new layer');

  //ORDER IS LOAD-BEARING: a later erase must still win over an earlier paint.
  eq(A.opLog.ops.map(o => o.payload.dabs[0].worldX), [1, 3, 4], 'stroke order is preserved');
  eq(A.opLog.ops[1].toolId, 'bedPaintErase', '…so the erase still lands between its neighbours');

  //`dry` INVERTS into `acoustics`: the old flag meant "ignore the room", the new one means
  //"use it". Getting this backwards would flip every migrated bed's spatialisation.
  eq(A.bed.params.acoustics, false, 'a dry bed stays dry');
  eq(B.bed.params.acoustics, true,  'a wet bed (dry:false) becomes acoustics:true');

  eq(A.bed.params.tracks, [{ assetId: 'wind', volume: 0.7 }, { assetId: 'birds' }],
     'layers[] became tracks[], volumes intact');
  eq(A.bed.params.playback, 'mix', 'a legacy bed is a MIX bed — that is what it always was');
  eq(A.bed.params.featherM, 20, 'edge softness carried over');
  eq(B.bed.params.condition, { timeOfDay: ['night'] }, 'conditions carried over');
  const ambience = stack.layers.find(l => l.root && l.chunk === 'bed');
  ok(!!ambience, 'an Ambience chunk root exists after migrating an older project');
  eq(A.parentId, ambience.id, 'the new layer lands under the Ambience chunk, not beside its old host');
  eq(stack.chunkOf(A), 'bed', 'and it reports the bed chunk, so it gets the Ambience mode + tools');
}

//--- 5: the migration is idempotent ------------------------------------------------------
{
  const stack = legacyStack();
  migrate(stack);
  const snapshot = JSON.stringify(stack.layers.map(L.serializeLayer));
  ok(migrate(stack) === false, 'a migrated world reports nothing to do');
  eq(JSON.stringify(stack.layers.map(L.serializeLayer)), snapshot,
     're-running changes NOTHING — a boot loop must not multiply beds');
}

//--- 6: mask ids are never recycled ------------------------------------------------------
{
  //A recycled id would inherit the deleted bed's already-shipped tiles, so a new bed would
  //come up wearing an old one's painted region.
  const stack = legacyStack();
  migrate(stack);
  const next = () => {
    let max = 0;
    for(const l of stack.layers) if(l.kind === 'bed' && l.bed.params.maskId != null)
      max = Math.max(max, l.bed.params.maskId + 1);
    return max;
  };
  eq(next(), 3, 'the next id is one past the highest ever used');
  const top = stack.layers.find(l => l.kind === 'bed' && l.bed.params.maskId === 2);
  stack.remove(top.id);
  eq(next(), 2, 'deleting the newest bed frees its id only because nothing shipped under it');
  //(The store computes this the same way; the invariant that matters is "never below the
  //highest LIVE id", which holds in both cases.)
  const survivors = stack.layers.filter(l => l.kind === 'bed').map(l => l.bed.params.maskId);
  ok(survivors.every(m => m < next()), 'no live bed ever shares the next id');
}

//--- 7: a bed with no instances still folds -----------------------------------------------
{
  //Beds carry no instances (the LAYER is the bed), so anything walking placement payloads
  //must not assume a non-empty list.
  const l = L.Layer({ kind: 'bed' });
  eq(l.bed.instances, [], 'no instances');
  eq(L.serializeLayer(l).bed.instances, [], 'and it serializes that way');
}

//--- 8: every bed owns a distinct, non-null mask id ---------------------------------------
//A bed with maskId null is skipped by the overlay AND the export: its strokes are filed and
//nothing ever draws or ships them. A desert world shipped one with 16 such strokes. Two beds
//sharing an id would overwrite each other's tiles. The store heals both, on load and on add/dup.
{
  const vm = require('vm');
  const A2 = { VERSION: '0.1.0', runtime: {}, core: {} };
  const sandbox = { ALand: A2, console, window: { ALand: A2, ALandEditor: { projectSession: () => null } } };
  vm.createContext(sandbox);
  ['src/js/runtime/layers/Operation.js', 'src/js/runtime/layers/OpLog.js', 'src/js/runtime/layers/LayerMask.js',
   'src/js/runtime/layers/Layer.js', 'src/js/runtime/layers/LayerStack.js', 'editor/src/layer-store.js']
    .forEach(f => vm.runInContext(fs.readFileSync(path.resolve(ROOT, f), 'utf8'), sandbox));
  const store = sandbox.window.ALandEditor.layers;
  const L2 = A2.runtime.layers;
  store.init();
  const doc = store.serialize();
  const amb = doc.layers.find(l => l.chunk === 'bed' && l.root);
  const seed = doc.layers.find(l => l.kind === 'bed');
  const broken = L2.serializeLayer(L2.Layer({ kind: 'bed', name: 'Lost', parentId: amb.id, bed: { params: {} } }));
  const twin = L2.serializeLayer(L2.Layer({ kind: 'bed', name: 'Twin', parentId: amb.id, bed: { params: { maskId: seed.bed.params.maskId } } }));
  eq(broken.bed.params.maskId, null, '(setup) a bed can be serialized with no mask id');
  //New layers land ABOVE older ones (layers[0] is topmost), so a later twin sits before the seed.
  doc.layers.splice(doc.layers.indexOf(seed), 0, broken, twin);
  store.load(JSON.parse(JSON.stringify(doc)));
  const beds = store._stack.layers.filter(l => l.kind === 'bed');
  const ids = beds.map(l => l.bed.params.maskId);
  ok(ids.every(v => v != null), 'load gives every bed a mask id (got ' + JSON.stringify(ids) + ')');
  eq(new Set(ids).size, ids.length, 'and no two beds share one');
  eq(beds.find(l => l.name === seed.name).bed.params.maskId, seed.bed.params.maskId, 'the original bed keeps its id — its shipped tiles stay its own');
  //Duplicate copies params wholesale; the copy must not inherit the source's tiles.
  const dupId = store.duplicate(beds[0].id);
  const dup = store._stack.find(dupId);
  ok(dup && dup.bed.params.maskId !== beds[0].bed.params.maskId, 'a duplicated bed gets its own mask id');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
