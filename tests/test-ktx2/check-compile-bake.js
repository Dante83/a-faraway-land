//check-compile-bake.js — Compile Land's side of the KTX2 pass (editor/src/compile.js
//bakeMaterialArrays), in Node: the REAL compile.js and the REAL MaterialLibrary, with a fake dev
//server and a canvas stub.
//
//  · each layer is drawn by MaterialLibrary._rasterizeLayer with the material's own flip/routing
//    and posted at the array size (a multiple of 4, fitted to the KTX2 budget)
//  · the block written into the shipped map.json matches what the runtime's _precompiledPlan
//    accepts, cache-busted, with road materials listed in `sources`
//  · no encoder → skipped, a failed bake → failed; both leave map.json without the block
//  · B.compile wires it: the dist map.json is re-written with the block after the copies
//
//  node tests/test-ktx2/check-compile-bake.js
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');

let pass = 0, fail = 0;
const check = (c, m) => { if(c){ pass++; console.log('[ ok ] ' + m); } else { fail++; console.log('[FAIL] ' + m); } };

//--- stubs: THREE, a canvas that honours the destination size, images ------------------------------
const THREE = {
  RGBAFormat: 'RGBAFormat', RedFormat: 'RedFormat', UnsignedByteType: 'u8', FloatType: 'f32',
  LinearFilter: 1, NearestFilter: 2, LinearMipmapLinearFilter: 3, ClampToEdgeWrapping: 4, RepeatWrapping: 5,
  SRGBColorSpace: 'srgb', NoColorSpace: '',
  DataTexture: function(d, w, h){ this.image = { data: d, width: w, height: h }; this.dispose = () => {}; },
  DataArrayTexture: function(d, w, h, n){ this.image = { data: d, width: w, height: h, depth: n }; this.dispose = () => {}; }
};
const img = (w, h, rgb) => ({ width: w, height: h, naturalWidth: w, naturalHeight: h, _rgb: rgb });
global.document = {
  createElement(){
    const cv = { width: 1, height: 1 }; let buf = null;
    cv.getContext = () => ({
      clearRect(){ buf = null; },
      drawImage(im){ const n = cv.width * cv.height; buf = new Uint8ClampedArray(n * 4);
        for(let i = 0; i < n; i++){ buf[i*4] = im._rgb[0]; buf[i*4+1] = im._rgb[1]; buf[i*4+2] = im._rgb[2]; buf[i*4+3] = 255; } },
      getImageData(x, y, w, h){ return { data: buf || new Uint8ClampedArray(w * h * 4) }; }
    });
    return cv;
  }
};
global.THREE = THREE;
const ALand = { VERSION: '0.1.0', core: {}, runtime: {} };
['src/js/core/version.js', 'src/js/core/schema.js'].forEach((f) => new Function('ALand', fs.readFileSync(path.join(ROOT, f), 'utf8'))(ALand));
new Function('ALand', 'THREE', 'document', fs.readFileSync(path.join(ROOT, 'src/js/runtime/shading/MaterialLibrary.js'), 'utf8'))(ALand, THREE, global.document);
const ML = ALand.runtime.MaterialLibrary;
const IMAGES = {
  'materials/rock/albedo.png': img(500, 500, [90, 80, 70]), 'materials/rock/normal.png': img(500, 500, [128, 40, 255]),
  'materials/rock/orm.png': img(250, 250, [10, 20, 30]),
  'materials/road/albedo.png': img(256, 256, [50, 50, 50]),
  'materials/lamp/albedo.png': img(128, 128, [200, 200, 0]), 'materials/lamp/emissive.png': img(128, 128, [255, 255, 255])
};
ML.prototype._loadImage = (url) => {
  const k = String(url).replace('/projects/w/', '');
  return IMAGES[k] ? Promise.resolve(IMAGES[k]) : Promise.reject(new Error('404 ' + url));
};

//--- compile.js under the editor bridge, with a fake dev server -----------------------------------
const B = {
  projectId: 'w',
  projectPath: (rel) => 'w/' + rel,
  projectUrl: (rel) => '/projects/w/' + rel,
  cleanMapJson: (m) => JSON.parse(JSON.stringify(m))
};
global.window = { ALandEditor: B, ALand };
global.ALand = ALand;
new Function(fs.readFileSync(path.join(ROOT, 'editor/src/compile.js'), 'utf8'))();

let server;   //{ tools, bake: 'ok'|'error', layers: [] }
global.fetch = (url, init) => {
  const u = String(url);
  const json = (o) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(o), text: () => Promise.resolve(JSON.stringify(o)) });
  if(u === '/editor-api/ktx2-probe') return json({ tools: server.tools, ffmpeg: server.ffmpeg === undefined ? '6.1' : server.ffmpeg });
  //A fake project disk with real bytes, for the content versions (section 9).
  if(server.files){
    const k = u.replace(/^\/projects\/w\//, '').replace(/^\/src\/js\//, 'SRC:');
    if(server.files[k] !== undefined){
      const bytes = Buffer.from(server.files[k]);
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob([bytes])),
                               json: () => Promise.resolve(JSON.parse(bytes.toString())), text: () => Promise.resolve(bytes.toString()) });
    }
  }
  if(u === '/projects/w/objects.json' && server.objectsJson) return json(server.objectsJson);
  if(u === '/editor-api/optimize-asset'){
    const b = JSON.parse(init.body);
    (server.optimized || (server.optimized = [])).push(b);
    const bad = server.optimizeFail && server.optimizeFail(b);
    if(bad) return Promise.resolve({ ok: false, status: bad.status, text: () => Promise.resolve(bad.text), json: () => Promise.resolve(null) });
    const k = b.kind === 'glb' ? { converted: 3 } : (b.opts && b.opts.map && b.opts.ktx2 !== false ? { converted: 1 } : { converted: 0, reason: 'usage' });
    const hashed = server.hashes ? { hash: 'h' + b.dest.length + 'x' + b.src.length } : {};
    if(server.hashes && k.converted){ if(b.kind === 'glb') k.fallbackHash = 'fb' + b.dest.length; else k.hash = 'kt' + b.dest.length; }
    return json(Object.assign({ ok: true, optimized: true, bytesIn: 10, bytesOut: 5, ktx2: k }, hashed));
  }
  if(u.indexOf('/editor-api/ktx2-layer?') === 0){
    const q = new URLSearchParams(u.split('?')[1]);
    server.layers.push({ map: q.get('map'), layer: +q.get('layer'), w: +q.get('w'), h: +q.get('h'), bytes: init.body, job: q.get('job') });
    return json({ ok: true });
  }
  if(u === '/editor-api/ktx2-bake'){ server.bakeReq = JSON.parse(init.body); return json({ id: 'w:' + server.bakeReq.job }); }
  if(u.indexOf('/editor-api/ktx2-status') === 0){
    return json(server.bake === 'ok'
      ? { state: 'done', result: { ok: true, tools: ['basisu 1.16.4'], files: { albedo: { bytes: 4e6 }, normal: { bytes: 5e6 }, orm: { bytes: 3e6 } } } }
      : { state: 'error', error: 'basisu: exit 1 boom' });
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve(null), text: () => Promise.resolve('404') });
};
const quiet = { log: console.log };
console.info = () => {};

const distMap = () => ({
  version: '0.1.0',
  materials: [
    { name: 'rock', albedo: 'materials/rock/albedo.png', normal: 'materials/rock/normal.png', orm: 'materials/rock/orm.png', normalFlipY: true },
    { name: 'road', albedo: 'materials/road/albedo.png', ormRouting: { ao: 'b', rough: 'g', metal: 'r' } },
    { name: 'lamp', albedo: 'materials/lamp/albedo.png', emissive: 'materials/lamp/emissive.png' }
  ]
});

(async () => {
  //1. the happy path
  server = { tools: ['basisu 1.16.4'], bake: 'ok', layers: [] };
  const steps = [];
  const rep = await B._bakeMaterialArrays(distMap(), 'mwx9', ['road', 'not-a-material'], (s) => steps.push(s));
  check(rep.status === 'ok', 'with an encoder the pass succeeds (' + rep.status + (rep.reason ? ': ' + rep.reason : '') + ')');
  const b = rep.block || {};
  check(b.width === 500 && b.height === 500, 'the array takes the biggest map (500²: a multiple of 4, inside the KTX2 budget)');
  check(server.layers.length === 9 && server.layers.every((l) => l.w === 500 && l.h === 500 && l.bytes.length === 500 * 500 * 4),
        'every material posts albedo, normal and ORM, raw RGBA at the array size');
  const L = (map, k) => server.layers.find((l) => l.map === map && l.layer === k).bytes;
  check(L('normal', 0)[1] === 255 - 40, "the material's DX→GL flip is applied, exactly as the runtime applies it");
  check(L('orm', 1)[0] === 255 && L('orm', 1)[1] === 230, 'a missing ORM is the runtime\'s neutral fill (AO 255, rough 230)');
  check(L('normal', 2)[0] === 128 && L('normal', 2)[2] === 255, 'a missing normal map is the flat +Z fill');
  check(L('albedo', 2)[0] === 200, 'and present maps are their own pixels');
  check(server.bakeReq.layers === 3 && server.bakeReq.dest === 'materials/arrays' && server.bakeReq.job === 'mwx9',
        'the bake is asked for 3 layers into dist/materials/arrays');
  check(b.version === 1 && b.layers === 3 && b.names.join() === 'rock,road,lamp', 'the block names the materials in id order');
  check(b.albedo === 'materials/arrays/albedo.ktx2?b=mwx9' && /normal\.ktx2\?b=mwx9$/.test(b.normal), 'its URLs are project-relative and cache-busted by build');
  check(b.sources.join() === 'road', "road strips' materials keep their PNGs (and unknown ids are dropped)");
  check(ML._precompiledPlan(b, distMap().materials) === b, "the runtime's _precompiledPlan accepts it as written");
  check(steps.some((s) => /encoding/.test(s)), 'progress reports the encode');
  const v = ALand.core.validateMap ? ALand.core.validateMap(Object.assign(distMap(), { materialArrays: b, bounds: { size: [1, 1] } })) : null;
  check(!v || !(v.warnings || []).some((w) => /materialArrays/.test(w)), 'validateMap knows the materialArrays field');

  //2. no encoder: skipped, nothing posted
  server = { tools: [], bake: 'ok', layers: [] };
  const r2 = await B._bakeMaterialArrays(distMap(), 'mwx9', []);
  check(r2.status === 'skipped' && /no KTX2 encoder/.test(r2.reason) && !server.layers.length, 'no encoder: skipped, with the reason, and no layers posted');

  //3. the encoder fails: failed, no block
  server = { tools: ['toktx 4.3.2'], bake: 'error', layers: [] };
  const r3 = await B._bakeMaterialArrays(distMap(), 'mwx9', []);
  check(r3.status === 'failed' && /boom/.test(r3.reason) && !r3.block, 'an encoder failure is reported and ships no block');

  //4. B.compile wires it in: map.json re-written with the block, the ledger records it
  const writes = {};
  B._postFile = (p, b64) => { writes[p] = /\.json$/.test(p) ? JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) : Buffer.from(b64, 'base64').toString('utf8'); return Promise.resolve(true); };
  B._postBlob = (p, blob) => Promise.resolve(true);
  B._jsonToBase64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
  B.writeMapJson = () => Promise.resolve(true);
  B.bake = () => Promise.resolve(0);
  B._bakeReport = { steps: [], failed: 0 };
  B._manifest = { name: 'w' };
  const mapJ = Object.assign(distMap(), { bounds: { size: [256, 256], heightEncoding: [0, 100], verticalRange: [0, 50] }, sources: {} });
  B.director = { mapJson: mapJ, materialExtensions: null };
  const realLog = console.log, realWarn = console.warn; console.log = () => {}; console.warn = () => {};
  server = { tools: ['basisu 1.16.4'], bake: 'ok', layers: [] };
  let led;
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
  const shipped = writes['w/dist/map.json'];
  check(shipped && shipped.materialArrays && shipped.materialArrays.layers === 3, 'B.compile re-writes dist/map.json with materialArrays');
  check(led && led.materialArrays && led.materialArrays.status === 'ok', 'and dist.json records the pass');
  server = { tools: [], bake: 'ok', layers: [] };
  console.log = () => {}; console.warn = () => {};
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
  check(!writes['w/dist/map.json'].materialArrays && led.materialArrays.status === 'skipped', 'with no encoder the shipped map.json has no block (PNG fallback)');
  console.log = () => {}; console.warn = () => {};
  try { led = await B.compile(B.director, { bake: false, ktx2: false }); } finally { console.log = realLog; console.warn = realWarn; }
  check(led.materialArrays.status === 'skipped' && led.materialArrays.reason === 'turned off', '{ktx2: false} turns the pass off');

  //5. objects: the size pass's KTX2 results reach the shipped objects.json
  ALand.runtime.ObjectMaterial = { TEX_CHANNELS: [{ key: 'albedo' }, { key: 'normal' }, { key: 'orm' }, { key: 'emissive' }] };
  new Function('ALand', fs.readFileSync(path.join(ROOT, 'src/js/runtime/objects/ObjectLibrary.js'), 'utf8'))(ALand);
  ALand.runtime.layers = { ObjectCompositor: { fold: () => [{ assetId: 'tree', id: 'i1', x: 1, y: 0, z: 1 }] } };
  B.layers = { getState: () => ({ layers: [{ kind: 'objects', id: 'L1', name: 'trees' }] }) };
  server = { tools: ['basisu 1.16.4'], bake: 'ok', layers: [], objectsJson: { assets: [
    { id: 'tree', file: 'tree.glb', config: { materialTextures: { Bark: { albedo: 'bark.png', normal: 'bark_n.png' }, Leaf: { albedo: 'leaf.png', orm: 'leaf.png' } } } },
    { id: 'unused', file: 'unused.glb' } ] } };
  console.log = () => {}; console.warn = () => {};
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
  const oj = writes['w/dist/objects.json'];
  const tree = oj && oj.assets.find((a) => a.id === 'tree');
  check(tree && tree.url === 'objects/tree/lod0.glb' && tree.fallback === 'objects/tree/lod0-fallback.glb',
        'a model the size pass turned KTX2 names its -fallback.glb in objects.json');
  check(oj && JSON.stringify(oj.ktx2Textures) === JSON.stringify(['bark.png', 'bark_n.png']),
        'and objects.json lists the Materials-tab maps that got a .ktx2 (not leaf.png: colour AND data)');
  const sent = (n) => (server.optimized || []).find((b) => b.src === 'objects/textures/' + n);
  check(sent('bark_n.png') && sent('bark_n.png').kind === 'texture' && sent('bark_n.png').opts.map === 'normal' && sent('bark.png').opts.map === 'albedo',
        'each map is sent with its codec: the normal map as one, the albedo as sRGB colour');
  server.objectsJson.assets[0].config = {};
  server.optimized = [];
  console.log = () => {}; console.warn = () => {};
  B.distKtx2 = false;
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; delete B.distKtx2; }
  check((server.optimized || []).every((b) => b.opts.ktx2 === false), 'ALandEditor.distKtx2 = false reaches the size pass too');

  //6. the Texture compression setting: project level, per-object override, terrain follows the project
  let projMode = 'small';
  B.TEXTURE_COMPRESSION = ['off', 'small', 'balanced', 'quality'];
  B.textureCompression = () => projMode;
  server.objectsJson.assets[0].config = { textureCompression: 'quality', materialTextures: { Bark: { albedo: 'bark.png' } } };
  server.objectsJson.assets.push({ id: 'rock', file: 'rock.glb', config: {} });
  ALand.runtime.layers.ObjectCompositor.fold = () => [{ assetId: 'tree', id: 'i1' }, { assetId: 'rock', id: 'i2' }];
  server.optimized = []; server.layers = []; server.bakeReq = null;
  console.log = () => {}; console.warn = () => {};
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
  const sentSrc = (src) => (server.optimized || []).find((b) => b.src === src) || { opts: {} };
  check(sentSrc('objects/tree.glb').opts.ktx2Mode === 'quality' && sentSrc('objects/textures/bark.png').opts.ktx2Mode === 'quality',
        "an object's own Texture compression (Best quality) reaches its GLB and its Materials-tab maps");
  check(sentSrc('objects/rock.glb').opts.ktx2Mode === 'small', 'an object without one takes the project\'s (Small)');
  check(server.bakeReq && server.bakeReq.settings.mode === 'small' && led.materialArrays.block.mode === 'small',
        'the terrain arrays are baked at the project\'s level, and map.json says which');
  projMode = 'off';
  server.optimized = []; server.layers = []; server.bakeReq = null;
  server.objectsJson.assets[0].config = {};
  console.log = () => {}; console.warn = () => {};
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
  check(!server.bakeReq && led.materialArrays.status === 'skipped' && /Off/.test(led.materialArrays.reason) && !writes['w/dist/map.json'].materialArrays,
        'Off: no terrain arrays (the build ships the PNGs, as before)');
  check(sentSrc('objects/rock.glb').opts.ktx2 === false && sentSrc('objects/tree.glb').opts.ktx2 === false,
        'Off: every object ships its WebP model and no .ktx2');
  delete B.textureCompression; delete B.TEXTURE_COMPRESSION;

  //7. what a size-pass failure switches off, and the progress the KTX2 stage reports
  const compileWith = async (srv, opts) => {
    server = Object.assign({ tools: ['basisu 1.16.4'], bake: 'ok', layers: [], optimized: [] }, srv);
    server.objectsJson = { assets: [
      { id: 'tree', file: 'tree.glb', config: { materialTextures: { Bark: { albedo: 'bark.png' } } } },
      { id: 'rock', file: 'rock.glb', config: {} } ] };
    ALand.runtime.layers.ObjectCompositor.fold = () => [{ assetId: 'tree', id: 'i1' }, { assetId: 'rock', id: 'i2' }];
    const progress = [];
    console.log = () => {}; console.warn = () => {};
    try { return { led: await B.compile(B.director, Object.assign({ bake: false, onProgress: (d, t, ph, unit) => progress.push({ d, t, ph, unit }) }, opts)), progress }; }
    finally { console.log = realLog; console.warn = realWarn; }
  };
  const sentTo = (srv, src) => (server.optimized || []).filter((b) => b.src === src).length;
  //(a) one file the server cannot re-encode: it ships as it is, everything else is still optimised
  let r7 = await compileWith({ optimizeFail: (b) => b.src === 'objects/textures/bark.png' ? { status: 500, text: 'basisu: exit 1 boom' } : null });
  check(!r7.led.optimized.broken && r7.led.optimized.failed.texture && r7.led.optimized.failed.texture.length === 1 &&
        /boom/.test(r7.led.optimized.failed.texture[0].error), 'one file that fails ships as it is, recorded with its reason');
  check(sentTo(server, 'objects/rock.glb') === 1 && sentTo(server, 'objects/tree.glb') === 1, '...and the pass carries on for every other file');
  //(b) a dev server started before a kind existed: only that kind is off
  r7 = await compileWith({ optimizeFail: (b) => b.kind === 'texture' ? { status: 400, text: 'expected { project, kind: sound|glb, src, dest }' } : null });
  check(!r7.led.optimized.broken && r7.led.optimized.kindsOff.texture, 'a server that predates a kind turns off that kind only');
  check(sentTo(server, 'objects/rock.glb') === 1, '...models are still optimised');
  //(c) no ffmpeg: found before copying, named as the cause, nothing sent
  r7 = await compileWith({ ffmpeg: null });
  check(/ffmpeg was not found/.test(String(r7.led.optimized.broken)) && !(server.optimized || []).length,
        'no ffmpeg: the pass is off before any file is sent, and says why');
  check(r7.led.optimized.tools && r7.led.optimized.tools.ffmpeg === null, '...and dist.json records which tools were found');
  //(d) the bar: the terrain textures stage counts materials, then texture maps; never a parked 100%
  r7 = await compileWith({});
  const ktx = r7.progress.filter((p) => /^terrain textures/.test(p.ph));
  check(ktx.some((p) => p.unit === 'materials' && p.t === 3) && ktx.some((p) => p.unit === 'texture maps' && p.t === 3),
        'the terrain textures stage drives the bar: materials (of 3), then texture maps (of 3)');
  check(ktx.every((p) => p.d <= p.t && p.t > 0), '...with done never past total');
  check(r7.progress.some((p) => p.unit === 'files'), 'the copy phase still counts files');

  //8. object LOD levels: shipped beside lod0, listed in objects.json, KTX2 fallbacks recorded
  server = { tools: ['basisu 1.16.4'], bake: 'ok', layers: [], optimized: [] };
  server.objectsJson = { assets: [{ id: 'tree', file: 'tree.glb',
    config: { customLods: [{ name: 'LOD1', screen: 30, file: 'tree-lod1.glb' }, { name: 'LOD2', screen: 8, file: null }, { name: 'LOD3', screen: 3, file: 'tree-lod3.glb' }] } }] };
  ALand.runtime.layers.ObjectCompositor.fold = () => [{ assetId: 'tree', id: 'i1' }];
  console.log = () => {}; console.warn = () => {};
  try { led = await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
  const sent8 = (src) => (server.optimized || []).find((b) => b.src === src);
  check(sent8('objects/tree-lod1.glb') && sent8('objects/tree-lod1.glb').dest === 'objects/tree/lod1.glb' &&
        sent8('objects/tree-lod3.glb').dest === 'objects/tree/lod3.glb', "an object's LOD files ship beside lod0 as objects/<id>/lod<k>.glb, through the size pass");
  const tree8 = writes['w/dist/objects.json'].assets.find((a) => a.id === 'tree');
  check(tree8.lods && tree8.lods.length === 3 && tree8.lods[0].url === 'objects/tree/lod1.glb' && tree8.lods[1] === null && tree8.lods[2].url === 'objects/tree/lod3.glb',
        'objects.json lists them index-aligned with customLods (an unsaved level stays a hole)');
  check(tree8.lods[0].fallback === 'objects/tree/lod1-fallback.glb', 'a KTX2 LOD level records its -fallback.glb too');
  check(led.features.objectLOD === true, 'dist.json reports objectLOD');

  //9. CONTENT VERSIONS: every shipped URL carries the hash of its own bytes, not the build id
  const crypto = require('crypto');
  const sha = (b) => crypto.createHash('sha1').update(Buffer.from(b)).digest('hex').slice(0, 12);
  const mapV = Object.assign(distMap(), { bounds: { size: [256, 256], heightEncoding: [0, 100], verticalRange: [0, 50] },
    sources: { height: { type: 'heightmap-png', url: 'tiles/height/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 0 },
               splat:  { type: 'splatmap-rgba', url: 'tiles/splat/{lod}/{x}_{y}.png',  tileSize: 256, maxLod: 0 } } });
  const runV = async (files) => {
    B.director = { mapJson: JSON.parse(JSON.stringify(mapV)), materialExtensions: null };
    server = { tools: [], bake: 'ok', layers: [], optimized: [], hashes: true, files,
               objectsJson: { assets: [{ id: 'tree', file: 'tree.glb', config: { customLods: [{ screen: 30, file: 'tree-lod1.glb' }],
                                                                                 materialTextures: { Bark: { albedo: 'bark.png' } } } }] } };
    ALand.runtime.layers.ObjectCompositor.fold = () => [{ assetId: 'tree', id: 'i1' }];
    console.log = () => {}; console.warn = () => {};
    try { await B.compile(B.director, { bake: false }); } finally { console.log = realLog; console.warn = realWarn; }
    return { map: writes['w/dist/map.json'], objs: writes['w/dist/objects.json'], html: writes['w/dist/index.html'] };
  };
  const files1 = { 'tiles/height/0/0_0.png': 'H1', 'tiles/splat/0/0_0.png': 'S1', 'materials/rock/albedo.png': 'ROCK',
                   'SRC:runtime/shading/MaterialLibrary.js': 'ML1' };
  const v1 = await runV(files1);
  check(v1.map.materials[0].albedo === 'materials/rock/albedo.png?b=' + sha('ROCK'), 'a material image is versioned by its bytes');
  const hv1 = /\?b=([0-9a-f]{12})$/.exec(v1.map.sources.height.url), sv1 = /\?b=([0-9a-f]{12})$/.exec(v1.map.sources.splat.url);
  check(hv1 && sv1 && hv1[1] !== sv1[1], 'each tile source carries the content version of its own pyramid');
  const t1 = v1.objs.assets[0];
  check(/lod0\.glb\?b=h\d+x\d+$/.test(t1.url) && /lod0-fallback\.glb\?b=fb\d+$/.test(t1.fallback) && /lod1\.glb\?b=h/.test(t1.lods[0].url),
        'models, their fallbacks and LOD levels carry the hashes the size pass reported');
  check(v1.objs.textureVersions && v1.objs.textureVersions['bark.png'] && v1.objs.textureVersions['bark.png.ktx2'],
        'Materials-tab maps travel as a name → version table (file and .ktx2)');
  check(v1.html.indexOf('lib/runtime/shading/MaterialLibrary.js?b=' + sha('ML1')) > 0, 'a runtime script is versioned by its bytes');
  check(/lib\/runtime\/shading\/MaterialKTX2\.js\?b=[0-9a-z]+"/.test(v1.html), '…and a script whose bytes were not seen keeps the build id');
  //Rebuild with ONE tile changed: only that source re-versions
  const v2 = await runV(Object.assign({}, files1, { 'tiles/splat/0/0_0.png': 'S2' }));
  check(v2.map.sources.height.url === v1.map.sources.height.url, 'a rebuild leaves an unchanged pyramid\'s URL alone (visitors keep their cache)');
  check(v2.map.sources.splat.url !== v1.map.sources.splat.url, '…and re-versions the one whose tile changed');
  check(v2.map.materials[0].albedo === v1.map.materials[0].albedo, '…and every unchanged file keeps its URL');

  quiet.log('');
  quiet.log((fail ? '✗' : '✓') + ' check-compile-bake: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
