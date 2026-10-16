//check-object-folders — the object FOLDER LIST must survive save/reload.
//
//Every asset already persisted its `folder` id, and always had. The folder list itself did
//not: B.objectFolders was session-only ("persistence is a later pass"), so objects.json came
//back describing assets that pointed at folders which no longer existed. Nothing errored —
//the ids just dangled, every foldered asset read as unfiled, and the folders you had built
//were gone. That is the failure mode this pins: a silent one, invisible until you reopen.
//
//Folders now ride alongside `groups` and `pathKits` in objects.json, restored the same way,
//including the _seq recovery that stops a new folder from reusing a live id.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

function loadSave(){
  const writes = {};
  const sandbox = {
    console: { log(){}, info(){}, error(){}, warn(){} },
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
  sandbox.THREE = { GLTFExporter: function(){ this.parse = (s, ok) => ok(new ArrayBuffer(16)); } };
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
  return B;
}

//Stand-in ObjectLibrary: enough to take an asset back on load, keeping its saved folder.
function makeLib(){
  return {
    assets: [],
    getAssets(){ return this.assets; },
    importBuffer(buf, entry, cb){
      this.assets.push({ id: entry.id, name: entry.name, file: null, _persistFile: entry.file,
                         config: entry.config || {}, folder: entry.folder || null, format: entry.format });
      cb(true);
    },
  };
}

//The real store's shape (bridge.js): a list, a _seq for minting ids, and an _emit.
function makeFolders(list){
  return {
    list: (list || []).slice(),
    _seq: 1,
    _emits: 0,
    getFolders(){ return this.list.slice(); },
    _emit(){ this._emits++; },
  };
}

const ASSETS = [
  { id: 'obj-1', name: 'oak',    file: { name: 'oak.glb' },    config: {}, folder: 'ofld_2', size: 1, format: 'glb' },
  { id: 'obj-2', name: 'boulder', file: { name: 'boulder.glb' }, config: {}, folder: 'ofld_7', size: 1, format: 'glb' },
  { id: 'obj-3', name: 'loose',  file: { name: 'loose.glb' },  config: {}, folder: null,     size: 1, format: 'glb' },
];
const FOLDERS = [{ id: 'ofld_2', name: 'Trees', collision: 'phantom' }, { id: 'ofld_7', name: 'Rocks' }];

//--- 1. save writes the folder list ----------------------------------------------
{
  const B = loadSave();
  B.objects = { getAssets: () => ASSETS };
  B.objectGroups = { getGroups: () => [] };
  B.objectFolders = makeFolders(FOLDERS);
  B.pathKits = { getKits: () => [] };
  return B.saveObjects().then(() => {
    const doc = JSON.parse(Buffer.from(B._writes['test-world/objects.json'], 'base64').toString());
    C.check(Array.isArray(doc.folders), 'objects.json carries a folders array');
    C.eq(doc.folders.length, 2, 'both folders are written');
    C.eq(doc.folders[0].id, 'ofld_2', 'a folder keeps its id (that is what assets point at)');
    C.eq(doc.folders[1].name, 'Rocks', 'and its name');
    C.eq(doc.folders[0].collision, 'phantom', "and its Collision rule (the folder's pass-through default)");
    //The half that already worked — worth pinning next to the half that did not, since the
    //bug was precisely that these two disagreed.
    const oak = doc.assets.filter((a) => a.id === 'obj-1')[0];
    C.eq(oak.folder, 'ofld_2', "the asset's folder id is written too");
    return round2(doc);
  });
}

//--- 2. reload brings the folders back, ids intact --------------------------------
function round2(savedDoc){
  const B = loadSave();
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify(savedDoc)).toString('base64');
  const lib = makeLib();
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.objectFolders = makeFolders([]);
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then(() => {
    C.eq(B.objectFolders.list.length, 2, 'the folder list is restored');
    C.eq(B.objectFolders.list[0].id, 'ofld_2', 'with the SAVED ids, so assets still resolve');
    C.eq(B.objectFolders.list[1].name, 'Rocks', 'and the saved names');
    C.eq(B.objectFolders.list[0].collision, 'phantom', 'and the saved Collision rule');
    C.eq(B.objectFolders.list[1].collision, 'auto', 'a folder saved before rules existed comes back Auto');
    C.check(B.objectFolders._emits > 0, 'subscribers are told, so open pickers repopulate');

    //THE bug, stated as an assertion: every asset that was filed is still filed, and the
    //folder it names actually exists.
    const known = B.objectFolders.list.map((f) => f.id);
    const filed = lib.assets.filter((a) => a.folder);
    C.eq(filed.length, 2, 'both filed assets came back filed');
    for(const a of filed){
      C.check(known.indexOf(a.folder) >= 0,
        a.name + ' points at a folder that exists (' + a.folder + ')');
    }
    C.eq(lib.assets.filter((a) => a.id === 'obj-3')[0].folder, null, 'and the unfiled one stays unfiled');

    //_seq must clear the restored ids or createFolder would mint ofld_2 a second time and
    //two folders would answer to the same id.
    C.eq(B.objectFolders._seq, 8, '_seq resumes past the highest restored id (ofld_7 → 8)');
    return round3();
  });
}

//--- 3. a project saved before folders existed still loads ------------------------
function round3(){
  const B = loadSave();
  B._writes['test-world/objects.json'] = Buffer.from(JSON.stringify({
    version: '1',
    assets: [{ id: 'obj-1', name: 'oak', file: 'obj-1.glb', config: {}, folder: 'ofld_2', format: 'glb' }],
    groups: [],
  })).toString('base64');
  const lib = makeLib();
  B.objects = { _get: () => lib };
  B.objectGroups = { list: [], _emit(){} };
  B.objectFolders = makeFolders([]);
  B.pathKits = { list: [], _emit(){} };
  return B.loadObjects().then(() => {
    C.eq(lib.assets.length, 1, 'an objects.json with no folders key still loads its assets');
    C.eq(B.objectFolders.list.length, 0, 'and leaves the folder list alone rather than throwing');
    C.finish();
  });
}
