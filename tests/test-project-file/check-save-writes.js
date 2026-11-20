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
    Float32Array, Uint8Array, ArrayBuffer,
    Blob: function(parts){ this.parts = parts; },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    unescape: (s) => s,
    encodeURIComponent: (s) => s,
    FileReader: function(){
      this.readAsDataURL = () => { this.result = 'data:application/octet-stream;base64,AAAA'; this.onload(); };
    },
  };
  //Minimal GLTFExporter stub so _sceneToGLB's export branch (split children, and now
  //FBX/OBJ-sourced assets) can be exercised without a real THREE/WebGL context. save.js
  //checks BOTH `window.THREE` and a bare `THREE`, so both need to resolve to the same object.
  sandbox.THREE = {
    GLTFExporter: function(){
      this.parse = function(scene, onLoad /*, onError, options */){ onLoad(new ArrayBuffer(8)); };
    },
  };
  sandbox.window = {
    location: { search: opts.search || '', pathname: '/editor/' },
    sessionStorage: { getItem: () => null, setItem(){}, removeItem(){} },
    localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
    THREE: sandbox.THREE,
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
    //Raw byte writes (postBlob: mesh copies, exported GLBs). The stub used to 404 these, which
    //failed every round that writes a mesh before it reached its own checks.
    if(url.indexOf('/editor-api/write-raw?') === 0){
      const q = new URLSearchParams(url.split('?')[1]);
      if(opts.failWrites && opts.failWrites.test(q.get('path'))){
        return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('boom') });
      }
      writes[q.get('path')] = { raw: o.body, root: q.get('root') };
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
    return roundNonGltfExport();
  }, (e) => { console.warn = realWarn; throw e; });
}

function roundNonGltfExport(){
  //--- an FBX/OBJ-sourced asset has no glTF-family bytes to copy verbatim; it must go
  //through the SAME export-to-GLB path as a split child, not get mis-named 'obj-9.fbx'.
  const B = populate(loadSave({}));
  B.objects = { getAssets: () => [
    { id: 'obj-9', name: 'crate', file: { name: 'crate.fbx' }, scene: {}, config: {},
      folder: '', size: 10, format: 'FBX' },
  ] };
  return B.saveObjects().then((n) => {
    C.eq(n, 1, 'the FBX-sourced asset is listed in the manifest');
    const p = paths(B);
    C.check(p.indexOf('test-world/objects/obj-9.glb') >= 0,
      'an FBX-sourced asset is persisted as GLB, not obj-9.fbx');
    const objs = JSON.parse(Buffer.from(B._writes['test-world/objects.json'].base64, 'base64').toString());
    const entry = objs.assets.find((a) => a.id === 'obj-9');
    C.eq(entry.file, 'obj-9.glb', 'objects.json names the exported GLB');
    C.eq(entry.format, 'FBX', 'objects.json keeps the FBX provenance label for display');
    return roundLodExport();
  });
}

function roundLodExport(){
  //--- ATTACHED LOD LEVELS are live scenes with no source file of their own, exactly like a
  //split child or an FBX import, so each must be exported to its OWN GLB beside the base mesh
  //and named in the manifest. This is what makes reopening a project honest: without it the
  //inspector still lists the levels (they ride in config) while only the base mesh renders —
  //the levels look present and are not.
  const B = populate(loadSave({}));
  const cfg = { customLods: [ { name: 'grass_LOD1.fbx', source: 'custom', tris: 104, screen: 45 },
                              { name: 'grass_LOD2.fbx', source: 'custom', tris: 4, screen: 7 } ] };
  B.objects = { getAssets: () => [
    { id: 'obj-7', name: 'grass', file: { name: 'grass.fbx' }, scene: {}, config: cfg,
      folder: '', size: 1, format: 'FBX', _lodScenes: [{}, {}] },
  ] };
  return B.saveObjects().then(() => {
    const p = paths(B);
    C.check(p.indexOf('test-world/objects/obj-7.glb') >= 0, 'the base mesh is exported');
    C.check(p.indexOf('test-world/objects/obj-7-lod1.glb') >= 0, 'LOD1 is exported as its own GLB');
    C.check(p.indexOf('test-world/objects/obj-7-lod2.glb') >= 0, 'LOD2 is exported as its own GLB');
    const objs = JSON.parse(Buffer.from(B._writes['test-world/objects.json'].base64, 'base64').toString());
    const entry = objs.assets.find((a) => a.id === 'obj-7');
    const lods = entry.config.customLods;
    //The filenames are written back onto the config SYNCHRONOUSLY during the pass, because the
    //manifest captured `config` by reference and is only serialized at the end of the chain. If
    //that ordering ever breaks, the GLBs land on disk with nothing pointing at them.
    C.eq(lods[0].file, 'obj-7-lod1.glb', 'objects.json names the LOD1 file');
    C.eq(lods[1].file, 'obj-7-lod2.glb', 'objects.json names the LOD2 file');
    C.eq(lods[0].screen, 45, 'the switch threshold survives the round trip');
    C.check(!JSON.stringify(objs).includes('/'), 'no path separator leaks into the LOD filenames');
    return roundColliderExport();
  });
}

function roundColliderExport(){
  //--- an UPLOADED COLLISION MESH was session-only: after a reload the asset still said
  //collider:'mesh' and the hull was gone, so it collided as a box and its climbable top fell
  //back to 'top'. It is exported like a LOD level now, to <id>.collider.glb.
  const B = populate(loadSave({}));
  const rock = { id: 'obj-5', name: 'rock', _persistFile: 'obj-5.glb', _persisted: true, scene: {},
                 config: { collider: 'mesh', colliderMesh: 'rock_hull.fbx', colliderTris: 40 },
                 _colliderScene: {} };
  const tree = { id: 'obj-6', name: 'tree', _persistFile: 'obj-6.glb', _persisted: true, scene: {},
                 config: { collider: 'trunk' }, _colliderScene: {} };   //switched away from Mesh
  B.objects = { getAssets: () => [rock, tree] };
  return B.saveObjects().then(() => {
    const p = paths(B);
    C.check(p.indexOf('test-world/objects/obj-5.collider.glb') >= 0, 'the collision mesh is exported as its own GLB');
    C.check(p.indexOf('test-world/objects/obj-6.collider.glb') < 0, 'a hull the asset no longer uses is not written');
    const objs = JSON.parse(Buffer.from(B._writes['test-world/objects.json'].base64, 'base64').toString());
    const entry = objs.assets.find((a) => a.id === 'obj-5');
    C.eq(entry.config.colliderFile, 'obj-5.collider.glb', 'objects.json names the collider file');
    C.eq(entry.config.colliderMesh, 'rock_hull.fbx', 'and keeps the uploaded name for display');
    C.check(rock._colliderPersisted === true, 'the asset is marked persisted once the write lands');
    delete B._writes['test-world/objects/obj-5.collider.glb'];
    return B.saveObjects().then(() => {
      C.check(paths(B).indexOf('test-world/objects/obj-5.collider.glb') < 0, 'an unchanged hull is not re-written');
      rock._colliderPersisted = false;   //what loadColliderMesh does when the user swaps it
      return B.saveObjects();
    }).then(() => {
      C.check(paths(B).indexOf('test-world/objects/obj-5.collider.glb') >= 0, 'a REPLACED hull is written again');
      return roundMatTextures();
    });
  });
}

function roundMatTextures(){
  //--- HAND-ASSIGNED MATERIAL TEXTURES are the one asset payload that is NOT re-baked into the
  //mesh's GLB, and that is deliberate. saveObjects returns early for any asset that already has
  //a _persistFile (there is no dirty flag for object assets), so a map assigned after the first
  //save would never reach disk if it rode inside the GLB. They go out as loose files instead,
  //referenced by name from config.materialTextures — which means this round trip has to hold:
  //bytes in objects/textures/, names in objects.json, and NOTHING ELSE from that record
  //mistaken for a filename.
  const B = populate(loadSave({}));
  const cfg = {
    materialTextures: {
      Kentucky: { albedo: 'obj-3_L0_Kentucky_albedo.png', orm: 'obj-3_L0_Kentucky_orm.png',
                  ormAo: false, ormRough: true, ormMetal: false,
                  sides: 'double', normalFlipY: true, metalnessValue: 0.9 },
      Dirt: { albedo: null },   //the user cleared this one — a recorded removal, not a file
    },
    //An impostor overriding the base mesh's set with its own atlas. Its files live in the same
    //directory and must be fetched on reload too — miss this store and every LOD past the first
    //silently comes back untextured.
    lodMaterialTextures: {
      2: { Impostor: { albedo: 'obj-3_L2_Impostor_albedo.png' } },
    },
  };
  const pool = {
    'obj-3_L0_Kentucky_albedo.png':  { file: { name: 'Kentucky_BaseColor.png' }, persisted: false },
    'obj-3_L0_Kentucky_orm.png':     { file: { name: 'Kentucky_Roughness.png' }, persisted: false },
    'obj-3_L2_Impostor_albedo.png':  { file: { name: 'Kentucky1_LOD2.png' },     persisted: false },
    'obj-4_L0_old_albedo.png':       { file: { name: 'old.png' }, persisted: true },  //already on disk
  };
  B.objects = {
    _get: () => ({ _objTextures: pool }),
    getAssets: () => [
      { id: 'obj-3', name: 'kentucky', file: { name: 'kentucky.fbx' }, scene: {}, config: cfg,
        folder: '', size: 1, format: 'FBX' },
    ],
  };
  return B.saveObjects().then(() => {
    const p = paths(B);
    C.check(p.indexOf('test-world/objects/textures/obj-3_L0_Kentucky_albedo.png') >= 0,
      'an assigned ALBEDO is written into <project>/objects/textures/');
    C.check(p.indexOf('test-world/objects/textures/obj-3_L0_Kentucky_orm.png') >= 0,
      'so is the surface map — the channel this FBX could not carry through the importer');
    C.check(p.indexOf('test-world/objects/textures/obj-3_L2_Impostor_albedo.png') >= 0,
      "and so is a map assigned to an attached LOD's own material");
    C.check(p.indexOf('test-world/objects/textures/obj-4_L0_old_albedo.png') < 0,
      'a texture already on disk is not rewritten');
    C.check(pool['obj-3_L0_Kentucky_albedo.png'].persisted === true,
      'a written texture is marked persisted, so the next save skips it');

    const objs = JSON.parse(Buffer.from(B._writes['test-world/objects.json'].base64, 'base64').toString());
    const entry = objs.assets.find((a) => a.id === 'obj-3');
    const mt = entry.config.materialTextures;
    C.eq(mt.Kentucky.albedo, 'obj-3_L0_Kentucky_albedo.png', 'objects.json carries the albedo reference');
    C.eq(mt.Kentucky.ormRough, true, 'the surface-map channel routing round-trips');
    C.eq(mt.Kentucky.ormMetal, false, '…including the channels it does NOT supply');
    C.eq(mt.Kentucky.metalnessValue, 0.9, 'so does the flat value standing in for one of them');
    C.eq(mt.Kentucky.sides, 'double', 'and the face-sidedness');
    C.eq(mt.Kentucky.normalFlipY, true, 'and the normal Y-flip');
    C.eq(entry.config.lodMaterialTextures['2'].Impostor.albedo, 'obj-3_L2_Impostor_albedo.png',
      "the per-LOD override is stored under its level, not merged into the base mesh's set");
    //A cleared channel has to persist as an explicit null. Drop it and the map the source file
    //shipped comes back on the next reopen, undoing a removal the user actually made.
    C.check('albedo' in mt.Dirt && mt.Dirt.albedo === null,
      'a cleared channel persists as an explicit null, not as an absent key');
    //`sides` is a STRING and is indistinguishable from a filename by type alone — the reload path
    //has to key off the channel list, or every reopen fetches "double" from objects/textures/.
    C.check(p.every((x) => x.indexOf('/textures/double') < 0),
      'a non-filename string setting is never mistaken for a texture file');
    C.check(B._writes['test-world/objects/textures/obj-3_L0_Kentucky_albedo.png'].raw !== undefined,
      'textures go out as RAW bytes (write-raw), not base64-in-JSON that overflows Firefox on a 4K PNG');
    return roundMatTextureFailure();
  });
}

function roundMatTextureFailure(){
  //--- ONE TEXTURE THAT WILL NOT WRITE MUST NOT SINK THE SAVE. The white barrel: its map failed
  //to reach disk, the rejection broke the serial chain, and everything queued after it (other
  //textures, objects.json) was silently skipped. The editor kept rendering the map from memory;
  //a build asked for a file that did not exist.
  const B = populate(loadSave({ quiet: true, failWrites: /Barrel_color_albedo/ }));
  const pool = {
    'obj-64_L0_Barrel_color_albedo.png': { file: { name: 'barrel_albedo.png' }, persisted: false },
    'obj-64_L0_Barrel_color_normal.png': { file: { name: 'barrel_normal.png' }, persisted: false },
  };
  B.objects = {
    _get: () => ({ _objTextures: pool }),
    getAssets: () => [{ id: 'obj-64', name: 'barrel', file: { name: 'barrel.glb' }, scene: {}, folder: '',
      size: 1, format: 'GLB', config: { materialTextures: { Barrel_color: {
        albedo: 'obj-64_L0_Barrel_color_albedo.png', normal: 'obj-64_L0_Barrel_color_normal.png' } } } }],
  };
  return B.saveObjects().then(() => {
    const p = paths(B);
    C.check(p.indexOf('test-world/objects/textures/obj-64_L0_Barrel_color_normal.png') >= 0,
      'a failed texture write does not stop the next texture from being written');
    C.check(p.indexOf('test-world/objects.json') >= 0, '…nor the objects.json manifest');
    C.check(pool['obj-64_L0_Barrel_color_albedo.png'].persisted === false,
      'the failed one stays unpersisted, so the next save retries it');
    C.check(pool['obj-64_L0_Barrel_color_normal.png'].persisted === true, 'the one that landed is marked done');
  }, (err) => {
    C.check(false, 'saveObjects rejected on one bad texture instead of saving the rest: ' + err);
  }).then(round5);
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
