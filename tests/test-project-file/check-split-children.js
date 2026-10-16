//check-split-children — a split part must survive save/reload.
//
//Dante split an asset into children, saved, and they were gone. Root cause: splitAsset
//carves geometry out of the parent, so a child has `file: null` — and saveObjects skipped
//every asset without a file, silently. objects.json came back well-formed and EMPTY, which
//is indistinguishable from "nothing was imported".
//
//First fix persisted a RECIPE (parent + which piece) and re-derived children on load. That
//died against the actual workflow: import a model of three trees, split it, then DELETE the
//combined original. With the parent gone there is nothing to re-derive from.
//
//So a split part is now EXPORTED to its own GLB (vendored THREE.GLTFExporter) and becomes a
//first-class asset that does not depend on its parent existing. The recipe rides along as
//provenance, and still drives a legacy fallback for projects saved before the export existed.
//
//The load side is the delicate half. Re-derivation mints FRESH ids, but placed instances
//reference the ORIGINAL child ids in their op payloads — so a re-derived child must take
//its saved id back, or every placed split part silently fails to resolve on reopen.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

function loadSave(){
  const writes = {};
  const warnings = [];
  const sandbox = {
    console: { log(){}, info(){}, error(){}, warn: (...a) => warnings.push(a.join(' ')) },
    Promise, JSON, Object, Array, Date, Error, Math, isFinite, String, Number,
    Float32Array, Uint8Array, ArrayBuffer,
    Blob: function(p){ this.parts = p; },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    unescape: (s) => s, encodeURIComponent: (s) => s,
    FileReader: function(){
      this.readAsDataURL = () => { this.result = 'data:model/gltf-binary;base64,AAAA'; this.onload(); };
    },
  };
  sandbox.window = {
    location: { search: '', pathname: '/editor/' },
    sessionStorage: { getItem: () => null, setItem(){}, removeItem(){} },
    localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  };
  //A stand-in exporter: the real one is vendored three.js, exercised in the browser. What
  //this suite pins is that saveObjects ROUTES split parts through it and writes the result.
  sandbox.THREE = {
    GLTFExporter: function(){
      this.parse = (scene, onDone, onErr, opts) => {
        if(!scene){ onErr(new Error('no scene')); return; }
        onDone(new ArrayBuffer(16));
      };
    },
  };
  sandbox.window.THREE = sandbox.THREE;
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.fetch = (url, o) => {
    if(url === '/editor-api/write-file'){
      const b = JSON.parse(o.body);
      writes[b.path] = b.base64;
      return Promise.resolve({ ok: true, status: 200 });
    }
    //Raw byte writes (postBlob). Unhandled, they 404'd and failed the suite before its checks.
    if(url.indexOf('/editor-api/write-raw?') === 0){
      writes[new URLSearchParams(url.split('?')[1]).get('path')] = '';
      return Promise.resolve({ ok: true, status: 200 });
    }
    //Serve saved object bytes back on load.
    if(/\/projects\/test-world\/objects\//.test(url)){
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
    }
    if(/objects\.json$/.test(url) && writes['test-world/objects.json']){
      return Promise.resolve({ ok: true, status: 200,
        json: () => Promise.resolve(JSON.parse(Buffer.from(writes['test-world/objects.json'], 'base64').toString())) });
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
  };
  vm.createContext(sandbox);
  for(const f of ['editor/src/project.js', 'editor/src/project-file.js', 'editor/src/save.js']){
    vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, f), 'utf8'), sandbox);
  }
  const B = sandbox.window.ALandEditor;
  B._writes = writes;
  B._warnings = warnings;
  return B;
}

//A stand-in ObjectLibrary: splitAsset produces `pieces` deterministic children, exactly as
//the real one does (fresh ids, parentId, file:null, _split recipe).
function makeLib(pieces){
  return {
    assets: [],
    _seq: 0,
    getAssets(){ return this.assets; },
    importBuffer(buf, entry, cb){
      this.assets.push({ id: entry.id, name: entry.name, file: null, _persistFile: entry.file,
                         config: entry.config || {}, folder: entry.folder || null, format: entry.format });
      cb(true);
    },
    splitAsset(parentId, spec){
      const parent = this.assets.filter((a) => a.id === parentId)[0];
      if(!parent) return 0;
      for(let gi = 0; gi < pieces; gi++){
        this.assets.push({
          id: 'obj-' + (++this._seq), name: parent.name + ' #' + (gi + 1),
          parentId, file: null, url: null, config: Object.assign({}, parent.config),
          folder: parent.folder || null,
          _split: { mode: spec.mode, rows: spec.rows, cols: spec.cols, index: gi },
        });
      }
      return pieces;
    },
    _changed(){},
  };
}

const parent = () => ({ id: 'obj-1', name: 'Bridge', file: { name: 'bridge.glb' }, config: { scale: 2 },
                        folder: 'kits', size: { x: 1, y: 1, z: 1 }, format: 'glb' });
const childOf = (i, over) => Object.assign({
  id: 'obj-' + (i + 2), name: 'Bridge #' + (i + 1), parentId: 'obj-1', file: null, url: null,
  config: { scale: 2 }, folder: 'kits', format: 'glb',
  _split: { mode: 'grid', rows: 1, cols: 3, index: i },
}, over || {});

//--- 1. the recipe is saved, not dropped -----------------------------------------
{
  const B = loadSave();
  //A split child carries a live `scene`; that is what gets exported.
  B.objects = { getAssets: () => [parent(),
    childOf(0, { scene: { isScene: true } }), childOf(1, { scene: { isScene: true } }),
    childOf(2, { scene: { isScene: true } })] };
  B.objectGroups = { getGroups: () => [] };
  B.pathKits = { getKits: () => [] };
  return B.saveObjects().then((n) => {
    C.eq(n, 4, 'the parent and all three split parts are in the manifest');
    const doc = JSON.parse(Buffer.from(B._writes['test-world/objects.json'], 'base64').toString());
    const kids = doc.assets.filter((a) => a.split);
    C.eq(kids.length, 3, 'three entries carry a split recipe');
    C.eq(kids[0].split.parentId, 'obj-1', 'the recipe names the parent');
    C.eq(kids[0].split.cols, 3, 'the recipe carries the split spec');
    C.eq(kids[1].split.index, 1, 'the recipe records WHICH piece (provenance)');
    C.eq(kids[0].file, 'obj-2.glb', 'a split part now has a FILE of its own');
    for(const id of ['obj-2', 'obj-3', 'obj-4']){
      C.check(Object.keys(B._writes).indexOf('test-world/objects/' + id + '.glb') >= 0,
        'the exported GLB bytes for ' + id + ' are written into <project>/objects/');
    }
    C.check(doc.assets.some((a) => a.file === 'obj-1.glb'), 'the parent still saves its bytes');
    C.check(!B._warnings.some((w) => /could NOT be saved/.test(w)),
      'and nothing is reported as unsaveable any more');
    return round2(doc);
  });
}

//--- 2. reload brings them back from their OWN files, parent or no parent ---------
function round2(savedDoc){
  const B = loadSave();
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify(savedDoc)).toString('base64');
  const lib = makeLib(3);
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then(() => {
    const ids = lib.assets.map((a) => a.id).sort();
    C.eq(ids.length, 4, 'the parent and three parts are back in the library');
    for(const want of ['obj-1', 'obj-2', 'obj-3', 'obj-4']){
      C.check(ids.indexOf(want) >= 0, 'restored with its SAVED id ' + want + ' (placed instances resolve)');
    }
    const kid = lib.assets.filter((a) => a.id === 'obj-3')[0];
    C.eq(kid.name, 'Bridge #2', 'the saved name is restored, not regenerated');
    C.eq(kid.config.scale, 2, 'the saved config is restored');
    C.eq(kid.folder, 'kits', 'the saved folder is restored');
    C.eq(kid._persistFile, 'obj-3.glb', 'it knows its own file, so the next save rewrites it in place');
    return round2b();
  });
}

//--- 2b. THE WORKFLOW: parent deleted after splitting -----------------------------
//Import a model of three trees, split it, delete the combined original, save, reopen. The
//recipe design lost everything here; exported parts do not care that the parent is gone.
function round2b(){
  const B = loadSave();
  const doc = { version: '1', assets: [
    { id: 'obj-2', name: 'oak #1', file: 'obj-2.glb', config: {}, folder: null, format: 'GLB',
      split: { parentId: 'obj-1', mode: 'grid', rows: 3, cols: 1, index: 0 } },
    { id: 'obj-3', name: 'oak #2', file: 'obj-3.glb', config: {}, folder: null, format: 'GLB',
      split: { parentId: 'obj-1', mode: 'grid', rows: 3, cols: 1, index: 1 } },
  ], groups: [], pathKits: [] };
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify(doc)).toString('base64');
  const lib = makeLib(3);
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then((n) => {
    C.eq(n, 2, 'both parts load with the parent absent from the project entirely');
    C.check(lib.assets.some((a) => a.id === 'obj-2') && lib.assets.some((a) => a.id === 'obj-3'),
      'and they keep their saved ids, so placed instances still resolve');
    C.check(!B._warnings.some((w) => /parent .* is missing/.test(w)),
      'no missing-parent warning: an exported part does not need one');
    return round3();
  });
}

//--- 3. a deleted piece stays deleted (LEGACY recipe path) ------------------------
//Re-running the split always produces all N pieces; only the ones that were saved should
//survive, or reopening quietly repopulates parts the user removed.
function round3(){
  const B = loadSave();
  const doc = { version: '1', assets: [
    { id: 'obj-1', name: 'Bridge', file: 'obj-1.glb', config: {}, folder: null, format: 'glb' },
    { id: 'obj-2', name: 'Bridge #1', config: {}, split: { parentId: 'obj-1', mode: 'grid', rows: 1, cols: 3, index: 0 } },
    //pieces 1 and 2 were deleted by the user
  ], groups: [], pathKits: [] };
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify(doc)).toString('base64');
  const lib = makeLib(3);
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then(() => {
    C.eq(lib.assets.length, 2, 'only the parent and the one saved piece are in the library');
    C.check(lib.assets.some((a) => a.id === 'obj-2'), 'the saved piece is there');
    C.check(!lib.assets.some((a) => a._split && a._split.index === 2),
      'the deleted pieces are NOT silently repopulated');
    return round3b();
  });
}

//--- 3b. re-saving a restored part rewrites its own file, no parent needed --------
function round3b(){
  const B = loadSave();
  B.objects = { getAssets: () => [
    { id: 'obj-2', name: 'oak #1', file: null, _persistFile: 'obj-2.glb', _persisted: true,
      config: {}, folder: null, format: 'GLB', _split: { mode: 'grid', rows: 3, cols: 1, index: 0 } },
  ] };
  B.objectGroups = { getGroups: () => [] };
  B.pathKits = { getKits: () => [] };
  return B.saveObjects().then((n) => {
    C.eq(n, 1, 'a restored split part re-saves');
    const doc = JSON.parse(Buffer.from(B._writes['test-world/objects.json'], 'base64').toString());
    C.eq(doc.assets[0].file, 'obj-2.glb', 'it keeps its filename across saves');
    C.check(!B._warnings.some((w) => /could NOT be saved/.test(w)), 'and is never treated as unsaveable');
    return round4();
  });
}

//--- 4. a missing parent is reported, not silently swallowed (LEGACY) ------------
function round4(){
  const B = loadSave();
  const doc = { version: '1', assets: [
    { id: 'obj-9', name: 'Orphan #1', config: {}, split: { parentId: 'obj-gone', mode: 'grid', rows: 1, cols: 2, index: 0 } },
  ], groups: [], pathKits: [] };
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify(doc)).toString('base64');
  const lib = makeLib(2);
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then(() => {
    C.eq(lib.assets.length, 0, 'nothing is invented when the parent is gone');
    C.check(B._warnings.some((w) => /parent obj-gone is missing/.test(w)),
      'the missing parent is named in a warning');
    return round5();
  });
}

//--- 5. a parent that now splits into FEWER pieces is reported -------------------
//If the parent were re-imported differently, `index` could address a piece that no longer
//exists. Restoring nothing there is right; doing it silently is not.
function round5(){
  const B = loadSave();
  const doc = { version: '1', assets: [
    { id: 'obj-1', name: 'Bridge', file: 'obj-1.glb', config: {}, format: 'glb' },
    { id: 'obj-5', name: 'Bridge #4', config: {}, split: { parentId: 'obj-1', mode: 'grid', rows: 1, cols: 4, index: 3 } },
  ], groups: [], pathKits: [] };
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify(doc)).toString('base64');
  const lib = makeLib(2);   //the parent only yields 2 pieces now
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then(() => {
    C.check(!lib.assets.some((a) => a.id === 'obj-5'), 'the unreachable piece is not faked');
    C.check(B._warnings.some((w) => /no longer exists/.test(w)),
      'and the mismatch is explained rather than passed over');
    C.finish();
  });
}
