//check-undo-cursor — the redo stack survives a save/reload, and its assets survive
//with it.
//
//Two bugs live here, and they compound:
//
//  1. serialize() dropped this._redo and load() reset it to {}. The op logs persisted,
//     so the History panel came back looking complete — but every redo you had banked
//     was silently gone. "Undo history" that only goes one direction.
//
//  2. _referencedAssetIds() walked only the op LOGS. An op on a redo stack still points
//     at its frozen Float32 grid by id, so undoing an erosion bake and saving wrote an
//     assets.json that omitted that .bin. The grid was GC'd on disk while the op that
//     needed it was still reachable, and the redo replayed as a NO-OP.
//
//Fixing (1) without (2) is worse than fixing neither: persisting redo across reloads
//would widen the second bug's window from one session to permanent.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

const ROOT = C.ROOT;

//Load the layer runtime + the editor's layer store. Same shape as the other suites:
//a bare ALand namespace and the real files, no DOM.
function loadStore(session){
  const ALand = { VERSION: '0.1.0', runtime: {}, core: {} };
  const files = [
    'src/js/runtime/layers/Operation.js',
    'src/js/runtime/layers/OpLog.js',
    'src/js/runtime/layers/LayerMask.js',
    'src/js/runtime/layers/Layer.js',
    'src/js/runtime/layers/LayerStack.js'
  ];
  const sandbox = {
    ALand, console,
    //layer-store.js resolves its namespace off window.ALand, not the bare global.
    window: { ALand, ALandEditor: { projectSession: (k) => (session || {})[k] } }
  };
  vm.createContext(sandbox);
  for(const f of files) vm.runInContext(fs.readFileSync(path.resolve(ROOT, f), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(ROOT, 'editor/src/layer-store.js'), 'utf8'), sandbox);
  const store = sandbox.window.ALandEditor.layers;
  store.init();
  return { ALand, store, window: sandbox.window };
}

//--- redo survives serialize -> load ---------------------------------------------
{
  const { store } = loadStore();
  const l = store.addLayer ? store.addLayer('terrain') : null;
  C.check(!!store, 'the layer store loads outside the browser');

  //Build a stack by hand: one layer with two ops, one of them undone.
  const layer = store._stack.layers.filter(x => x.opLog)[0];
  C.check(!!layer, 'the default stack has a layer with an op log');

  layer.opLog.append({ action: 1, kind: 'stroke', payload: {} });
  layer.opLog.append({ action: 2, kind: 'bake', payload: { bakeId: 'bake-A' } });
  store.select(layer.id);
  C.eq(store.undoActive(), true, 'undoActive pops the bake onto the redo stack');
  C.eq(store._redo[layer.id].length, 1, 'the redo stack holds the popped op');

  const doc = JSON.parse(JSON.stringify(store.serialize()));
  C.check(!!doc.redo, 'serialize() emits a redo section');
  C.eq(doc.redo[layer.id].length, 1, 'the popped op is in the serialized redo stack');
  C.eq(doc.redo[layer.id][0].payload.bakeId, 'bake-A', 'and it still carries its asset id');

  //Reopen.
  const fresh = loadStore();
  fresh.store.load(doc);
  const reopened = fresh.store._stack.layers.filter(x => x.id === layer.id)[0];
  C.check(!!reopened, 'the layer comes back');
  C.eq(fresh.store._redo[layer.id] && fresh.store._redo[layer.id].length, 1,
    'the redo stack survives the reload (Ctrl+Shift+Z still works)');
  C.eq(fresh.store._redo[layer.id][0].payload.bakeId, 'bake-A',
    'the restored redo op still references its frozen grid');

  //And it actually redoes.
  fresh.store.select(layer.id);
  C.eq(fresh.store.redoActive(), true, 'redoActive succeeds after a reload');
  C.eq(reopened.opLog.ops.length, 2, 'the redone op is back in the log');
  C.eq(fresh.store._redo[layer.id].length, 0, 'and off the redo stack');
}

//--- redo for a deleted layer is dropped -----------------------------------------
//Otherwise it is an unreachable stack that still pins assets forever.
{
  const { store } = loadStore();
  const layer = store._stack.layers.filter(x => x.opLog)[0];
  const doc = JSON.parse(JSON.stringify(store.serialize()));
  doc.redo = Object.assign({}, doc.redo, {
    'layer-that-no-longer-exists': [{ action: 9, kind: 'bake', payload: { bakeId: 'ghost' } }]
  });
  const fresh = loadStore();
  fresh.store.load(doc);
  C.check(!('layer-that-no-longer-exists' in fresh.store._redo),
    'a redo stack for a missing layer is dropped, not carried forever');
}

//--- the active layer is restored -------------------------------------------------
{
  const { store } = loadStore();
  const layers = store._stack.layers.filter(x => x.opLog);
  const doc = JSON.parse(JSON.stringify(store.serialize()));
  const want = layers[layers.length - 1].id;

  const restored = loadStore({ activeLayerId: want });
  restored.store.load(doc);
  C.eq(restored.store._activeId, want, 'the session activeLayerId is restored');

  //A stale id must not leave the editor with no active layer at all.
  const stale = loadStore({ activeLayerId: 'gone' });
  stale.store.load(doc);
  C.check(!!stale.store._activeId, 'a stale activeLayerId falls back to the first content layer');
  C.check(stale.store._activeId !== 'gone', 'and does not keep the missing id');

  //No manifest at all (a legacy project) behaves exactly as before.
  const none = loadStore();
  none.store.load(doc);
  C.check(!!none.store._activeId, 'with no session recorded, the old first-content default still applies');
}

//--- asset GC keeps redo-referenced grids -----------------------------------------
//_referencedAssetIds is module-private in save.js, so exercise it through the real
//saveGridAssets against a fake write endpoint — the manifest it emits is the contract.
{
  const sandbox = {
    console, Promise, JSON, Object, Array, Date, Error,
    Blob: function(parts){ this.parts = parts; },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    unescape: (s) => s,
    encodeURIComponent: (s) => s,
    FileReader: function(){
      this.readAsDataURL = () => { this.result = 'data:application/octet-stream;base64,AAAA'; this.onload(); };
    },
    window: { ALandEditor: {
      projectPath: (r) => 'test-world/' + r,
      projectUrl: (r) => '/projects/test-world/' + r,
      writePathFromUrl: (u) => String(u).replace(/^\/+/, ''),
      cleanMapJson: (m) => m
    } }
  };
  const writes = {};
  sandbox.fetch = (url, opts) => {
    if(url === '/editor-api/write-file'){
      const body = JSON.parse(opts.body);
      writes[body.path] = body.base64;
      return Promise.resolve({ ok: true, status: 200 });
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(ROOT, 'editor/src/save.js'), 'utf8'), sandbox);
  const B = sandbox.window.ALandEditor;

  const grid = (id) => ({ delta: new Float32Array(4), w: 2, h: 2, worldX: 0, worldZ: 0 });
  B._bakeAssets = { 'in-log': grid(), 'in-redo': grid(), 'orphan': grid() };
  B.layers = {
    _stack: { layers: [
      { id: 'L1', opLog: { ops: [{ action: 1, payload: { bakeId: 'in-log' } }] } }
    ] },
    //An op that was undone: off the log, still on the redo stack.
    _redo: { 'L1': [{ action: 2, payload: { bakeId: 'in-redo' } }] }
  };

  return B.saveGridAssets().then(() => {
    const manifest = JSON.parse(Buffer.from(writes['test-world/assets.json'], 'base64').toString('utf8'));
    const ids = manifest.assets.map(a => a.id).sort();
    C.check(ids.indexOf('in-log') >= 0, 'an asset referenced by a live op is kept');
    C.check(ids.indexOf('in-redo') >= 0,
      'an asset referenced only by an UNDONE op is kept (else redo silently no-ops)');
    C.check(ids.indexOf('orphan') < 0, 'an unreferenced asset is still GCd');
    C.eq(ids.length, 2, 'exactly the two reachable assets are listed');
    C.check(!!writes['test-world/assets/in-redo.bin'],
      'and the redo asset bytes are actually written');
    C.finish();
  });
}
