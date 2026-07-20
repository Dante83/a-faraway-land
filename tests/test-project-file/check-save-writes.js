//check-save-writes — ⌘S must write EVERY sidecar, and imported assets must be COPIED
//into the project.
//
//Written after a browser round where nothing at all reached disk: no layers.json, no
//objects.json, no objects/. The ⌘S handler in bridge.js only console.errors, so a save
//that dies reports nothing to the user — the project simply stays empty and you find out
//when you reopen it.
//
//Two invariants:
//
//  1. save() writes layers.json + objects/sounds/cookies/assets manifests + the .aland,
//     and a failure in any one of them is not allowed to silently swallow the rest.
//  2. Imported bytes (meshes, audio, cookies, textures) live INSIDE the project folder.
//     A project that points at ~/Downloads/tree.glb breaks the moment that file is moved,
//     renamed or edited, and cannot be handed to anyone else.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

//The real save.js over a fake write endpoint. Everything save() touches is stubbed at the
//boundary it actually uses, so the control flow under test is production code.
function loadSave(opts){
  opts = opts || {};
  const writes = {};
  const sandbox = {
    console: opts.quiet ? { log(){}, warn(){}, error(){}, info(){} } : console,
    Promise, JSON, Object, Array, Date, Error, Math, isFinite,
    Float32Array, Uint8Array,
    Blob: function(parts){ this.parts = parts; },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    unescape: (s) => s,
    encodeURIComponent: (s) => s,
    FileReader: function(){
      this.readAsDataURL = () => { this.result = 'data:application/octet-stream;base64,AAAA'; this.onload(); };
    },
  };
  sandbox.window = {
    location: { search: opts.search || '', pathname: '/editor/' },
    sessionStorage: { getItem: () => null, setItem(){}, removeItem(){} },
    localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  };
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.fetch = (url, o) => {
    if(url === '/editor-api/write-file'){
      const body = JSON.parse(o.body);
      if(opts.failWrites && opts.failWrites.test(body.path)){
        return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('boom') });
      }
      writes[body.path] = { base64: body.base64, root: body.root };
      return Promise.resolve({ ok: true, status: 200 });
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
  };
  vm.createContext(sandbox);
  for(const f of ['editor/src/project.js', 'editor/src/project-file.js', 'editor/src/save.js']){
    vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, f), 'utf8'), sandbox);
  }
  const B = sandbox.window.ALandEditor;
  B._writes = writes;
  return B;
}

//A layer store and asset libraries with something in them, as a real session would have.
function populate(B){
  B.layers = {
    serialize: () => ({ version: '1', actionCounter: 3, layers: [{ id: 'L1', name: 'Terrain' }], redo: {} }),
    getActiveLayer: () => ({ id: 'L1' }),
    _stack: { layers: [{ id: 'L1', opLog: { ops: [{ action: 1, payload: { bakeId: 'grid-1' } }] } }] },
    _redo: {},
  };
  B._bakeAssets = { 'grid-1': { delta: new Float32Array(4), w: 2, h: 2, worldX: 0, worldZ: 0 } };

  //One imported mesh, still carrying its source File (that is what marks it unpersisted).
  //Shapes match bridge.js: every library exposes getAssets().
  B.objects = { getAssets: () => [
    { id: 'obj-1', name: 'tree', file: { name: 'tree.glb' }, config: {}, folder: '', size: 10, format: 'glb' },
  ] };
  B.objectGroups = { getGroups: () => [{ id: 'g1', name: 'Trees', assetIds: ['obj-1'] }] };
  B.pathKits = { getKits: () => [] };
  B.sounds = { getAssets: () => [
    { id: 'snd-1', name: 'wind', file: { name: 'wind.ogg' }, config: {}, format: 'ogg', duration: 3 },
  ] };
  B.cookies = { getAssets: () => [
    { id: 'ck-1', name: 'gobo', blob: {}, file: { name: 'gobo.png' }, width: 8, height: 8 },
  ] };
  return B;
}

const paths = (B) => Object.keys(B._writes).sort();

//--- 1. a save writes the whole project ------------------------------------------
{
  const B = populate(loadSave({}));
  return B.save({}).then((n) => {
    C.eq(n, 1, 'save() reports one project written');
    const p = paths(B);
    console.log('    wrote: ' + p.join(', '));
    for(const want of ['test-world/layers.json', 'test-world/assets.json', 'test-world/test-world.aland']){
      C.check(p.indexOf(want) >= 0, 'save writes ' + want);
    }
    C.check(p.every((x) => B._writes[x].root === 'projects'),
      'every write targets the projects root, not the repo');
    const layers = JSON.parse(Buffer.from(B._writes['test-world/layers.json'].base64, 'base64').toString());
    C.check(!!layers.layers, 'layers.json carries the stack');
    C.check('redo' in layers, 'layers.json carries the redo stacks');
    return round2();
  });
}

function round2(){
  //--- 2. imported assets are COPIED INTO the project ----------------------------
  //The whole point: a project must not depend on a file the user might move or edit.
  const B = populate(loadSave({}));
  return B.save({}).then(() => {
    const p = paths(B);
    C.check(p.indexOf('test-world/objects.json') >= 0, 'save writes objects.json');
    C.check(p.indexOf('test-world/objects/obj-1.glb') >= 0,
      'the imported MESH BYTES are copied into <project>/objects/');
    C.check(p.indexOf('test-world/sounds.json') >= 0, 'save writes sounds.json');
    C.check(p.some((x) => x.indexOf('test-world/sounds/snd-1') === 0),
      'the imported AUDIO BYTES are copied into <project>/sounds/');
    C.check(p.indexOf('test-world/cookies.json') >= 0, 'save writes cookies.json');
    C.check(p.some((x) => x.indexOf('test-world/cookies/ck-1') === 0),
      'the spot-light COOKIE BYTES are copied into <project>/cookies/');
    C.check(p.indexOf('test-world/assets/grid-1.bin') >= 0,
      'the frozen bake GRID is copied into <project>/assets/');

    const objs = JSON.parse(Buffer.from(B._writes['test-world/objects.json'].base64, 'base64').toString());
    C.eq(objs.assets[0].file, 'obj-1.glb', 'objects.json names a project-relative file, not a source path');
    C.check(!JSON.stringify(objs).includes('/'), 'no absolute or external path leaks into objects.json');
    C.eq(objs.groups.length, 1, 'the object LIBRARY (groups) is saved too');
    return round3();
  });
}

function round3(){
  //--- 3. one failing write must not swallow the rest ----------------------------
  //A save that dies partway used to leave you with no idea which half landed.
  const B = populate(loadSave({ quiet: true, failWrites: /objects\.json$/ }));
  return B.save({}).then(
    () => C.check(false, 'a failed sidecar write must reject, not resolve as success'),
    (err) => {
      C.check(/objects\.json/.test(String(err && err.message || err)),
        'a failed sidecar write rejects, naming the file that failed');
      C.check(paths(B).indexOf('test-world/layers.json') >= 0,
        'writes that already succeeded are still on disk');
      C.check(paths(B).indexOf('test-world/test-world.aland') < 0,
        'the .aland is NOT written when the save failed (it marks a complete project)');
      return round4();
    }
  );
}

function round4(){
  //--- 4. save must not depend on optional bridge state --------------------------
  //save() reads B._manifest.session directly. If project-file.js had not loaded, that is
  //a synchronous TypeError out of save() — which the ⌘S handler's .catch never sees,
  //because a synchronous throw is not a rejected promise. Nothing saves, nothing reports.
  const B = populate(loadSave({ quiet: true }));
  delete B._manifest;
  delete B.setProjectSession;
  delete B.saveManifest;
  let threw = null;
  let p;
  try { p = B.save({}); } catch(e){ threw = e; }
  C.check(!threw, 'save() does not throw synchronously when the manifest layer is absent');
  if(threw){ C.finish(); return; }
  return p.then(() => {
    C.check(paths(B).indexOf('test-world/layers.json') >= 0,
      'and it still writes the layer project');
    return roundSkip();
  }, (e) => { C.check(false, 'save() rejected without the manifest layer: ' + e.message); C.finish(); });
}

function roundSkip(){
  //--- an asset that CANNOT be persisted must say so, not vanish -----------------
  //saveObjects/saveSounds/saveCookies skip any asset with no source File (split children,
  //buffer-imported assets). That is a real limitation, but silently omitting it from the
  //manifest means the object simply is not there on reopen with nothing explaining why.
  const warnings = [];
  const B = loadSave({});
  B._sandboxConsole = warnings;
  //Re-point console.warn at a collector (the module captured `console` at load).
  const B2 = populate(B);
  B2.objects = { getAssets: () => [
    { id: 'obj-1', name: 'tree', file: { name: 'tree.glb' }, config: {} },
    { id: 'obj-2', name: 'split-child-leaf' },          //no file → cannot be written
  ] };
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  return B2.saveObjects().then((n) => {
    console.warn = realWarn;
    C.eq(n, 1, 'only the persistable object is listed in the manifest');
    C.check(warnings.some((w) => /could NOT be saved/.test(w) && /split-child-leaf/.test(w)),
      'the unpersistable object is NAMED in a warning, not dropped in silence');
    return round5();
  }, (e) => { console.warn = realWarn; throw e; });
}

function round5(){
  //--- 5. a save with nothing to save must REJECT, not report success -----------
  //bridge.js logs "saved project" on any resolution, so resolving 0 here meant a save
  //that wrote literally nothing still told the user it had worked. You then find out
  //when you reopen the project and your session is gone.
  const B = loadSave({ quiet: true });   //deliberately NOT populated: no layer store
  return B.save({}).then(
    () => C.check(false, 'a save with no layer store must reject, not resolve'),
    (err) => {
      C.check(/nothing to save/.test(String(err && err.message || err)),
        'a save with no layer store rejects with a readable reason');
      C.eq(Object.keys(B._writes).length, 0, 'and writes nothing');
      C.finish();
    }
  );
}
