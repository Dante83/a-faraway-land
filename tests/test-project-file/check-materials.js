//check-materials — imported textures must end up INSIDE the project.
//
//The gap this closes: importMaterial (bridge.js) decoded picked files into
//HTMLImageElements, injected them into the MaterialLibrary atlas, and wrote NOTHING to
//disk — map.json got {name, surfaceType, acoustic, movement} and no albedo/normal/orm
//path at all. Import a texture, paint with it, save, reload: a material with a name and
//no pixels.
//
//Two further traps this encodes:
//
//  * What gets written is the material's RETAINED SOURCE at its NATIVE resolution
//    (mat._sources), never the rasterized atlas layer. Writing the atlas layer meant every
//    import was persisted at the library's _w/_h — and since the atlas sized itself to
//    material 0, and every scaffolded world ships 64x64 flat-colour placeholders as
//    materials 0-3, a 2048² import was written back over the project at 64². One save and
//    the original pixels were gone.
//  * A path that escapes the project ('../shared/rock.png') or points at a server is
//    exactly the fragility being fixed — those get copied IN, not left alone.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

//The real MaterialLibrary of the most recent loadSave(), for makeDirector's load stamp.
let lastML = null;

function loadSave(){
  const writes = {};
  const sandbox = {
    console: { log(){}, warn(){}, error(){}, info(){} },
    Promise, JSON, Object, Array, Date, Error, Math, isFinite, String, Number,
    Float32Array, Uint8Array, Uint8ClampedArray, Uint32Array, ArrayBuffer,
    Blob: function(parts){ this.parts = parts; },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    unescape: (s) => s, encodeURIComponent: (s) => s,
    FileReader: function(){
      this.readAsDataURL = () => { this.result = 'data:image/png;base64,AAAA'; this.onload(); };
    },
    //_encodePngRGBA prefers CompressionStream and falls back to stored-deflate when it is
    //absent — which is the path taken here, and is itself worth exercising.
    TextEncoder,
  };
  //saveMaterials rasterizes each retained source through a canvas at the SOURCE's own size,
  //so the stub has to honour the requested dimensions rather than a fixed one — that is
  //exactly the property under test.
  sandbox.document = {
    createElement(tag){
      if(tag !== 'canvas') return {};
      const cv = { width: 0, height: 0 };
      cv.getContext = () => ({
        clearRect(){}, drawImage(){},
        getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      });
      return cv;
    },
  };
  sandbox.window = {
    location: { search: '', pathname: '/editor/' },
    sessionStorage: { getItem: () => null, setItem(){}, removeItem(){} },
    localStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  };
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.fetch = (url, o) => {
    if(url === '/editor-api/write-file'){
      const body = JSON.parse(o.body);
      writes[body.path] = body.base64;
      return Promise.resolve({ ok: true, status: 200 });
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
  };
  vm.createContext(sandbox);
  //The REAL MaterialLibrary, for the real hasHeightImage/hasEmissiveImage helpers that
  //saveMaterials consults — a stub here could drift from the shipping definition of "does
  //this material have a height map", which is the exact question the boolean-vs-path bug
  //got wrong. It touches THREE and document only inside methods we never call.
  sandbox.ALand = {};
  vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, 'src/js/runtime/shading/MaterialLibrary.js'), 'utf8'), sandbox);
  sandbox.window.ALand = sandbox.ALand;
  for(const f of ['editor/src/project.js', 'editor/src/project-file.js', 'editor/src/save.js']){
    vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, f), 'utf8'), sandbox);
  }
  const B = sandbox.window.ALandEditor;
  B._writes = writes;
  lastML = sandbox.ALand.runtime.MaterialLibrary;
  return B;
}

//A decoded source image, as MaterialLibrary retains it on mat._sources.
const img = (w, h) => ({ width: w, height: h, naturalWidth: w, naturalHeight: h });

//Attach retained sources at `res`x`res` to any material that doesn't already declare them.
//Height rides along only for materials that claim one, matching addMaterial.
function withSources(mats, res){
  mats.forEach((m) => {
    if(m._sources) return;
    m._sources = {
      albedo: img(res, res), normal: img(res, res), orm: img(res, res),
      height: (m._hasHeightImage || typeof m.height === 'string') ? img(res, res) : null,
      emissive: null,
    };
  });
  return mats;
}

//A director whose MaterialLibrary holds `mats`. `res` is the NATIVE size of the retained
//sources — deliberately different from the atlas size below, since the whole point is that
//the atlas no longer decides what reaches disk.
function makeDirector(mats, mapMaterials, res = 8, atlas = 4){
  const bpl = atlas * atlas * 4;
  //map.json entries arrive through the MaterialLibrary constructor, which records what disk
  //held (_diskSnap) — the baseline saveMaterials compares edits against. Model that load.
  (mapMaterials || []).forEach((e) => { if(e && e._diskSnap === undefined) e._diskSnap = lastML.entrySnapshot(e); });
  const n = mats.length;
  const fill = (byte) => { const a = new Uint8Array(bpl * n); a.fill(byte); return a; };
  return {
    mapUrl: '/projects/test-world/map.json',
    mapJson: { version: '0.1.0', materials: mapMaterials },
    materialLibrary: {
      materials: withSources(mats, res),
      _w: atlas, _h: atlas,
      _albedoData: fill(11), _normalData: fill(22), _ormData: fill(33), _heightData: fill(128),
    },
  };
}

const wrote = (B) => Object.keys(B._writes).sort();

//Width/height out of a written PNG's IHDR, so "at native resolution" is checked against the
//bytes that actually landed rather than against an intention.
function pngSize(B, p){
  const buf = Buffer.from(B._writes[p], 'base64');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

//--- 1. an imported material is written into the project -------------------------
{
  const B = loadSave();
  //As importMaterial leaves it: in the library, and in map.json with NO texture paths.
  //_hasHeightImage (not a boolean `height`) is how a not-yet-saved height map is flagged —
  //`height` is a PATH in the map.json contract, and this object IS the map.json entry.
  const mats = [{ name: 'Mossy Rock', tiling: 6, heightBlend: 0.4, _hbExplicit: true,
                  _hasHeightImage: true, _normalFlipY: true,
                  _ormRouting: { ao: 'b', rough: 'g', metal: 'r' } }];
  const d = makeDirector(mats, [{ name: 'Mossy Rock', surfaceType: 'rock' }], 8, 4);
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 1, 'one material written');
    const p = wrote(B);
    for(const m of ['albedo', 'normal', 'orm', 'height']){
      C.check(p.indexOf('test-world/materials/mossy-rock/' + m + '.png') >= 0,
        `the ${m} map is written into <project>/materials/`);
    }
    //THE regression this whole rewrite exists for: sources are 8x8, the atlas is 4x4.
    //Writing the atlas layer would have persisted 4x4 and destroyed the original.
    const sz = pngSize(B, 'test-world/materials/mossy-rock/albedo.png');
    C.eq(sz.w, 8, 'the albedo PNG is written at the SOURCE resolution, not the atlas resolution');
    C.eq(sz.h, 8, 'and at the source height');
    const e = d.mapJson.materials[0];
    C.eq(e.albedo, 'materials/mossy-rock/albedo.png', 'map.json records a project-relative albedo path');
    C.eq(e.orm, 'materials/mossy-rock/orm.png', 'map.json records the orm path');
    C.eq(e.tiling, 6, 'authoring fields ride along (tiling)');
    C.eq(e.heightBlend, 0.4, 'authoring fields ride along (heightBlend)');
    C.eq(e.surfaceType, 'rock', 'existing acoustic metadata is preserved, not clobbered');
    //Because the raw source is what reaches disk, the flip/routing are no longer baked into
    //the bytes and MUST survive as data, or the material reloads visibly wrong.
    C.eq(e.normalFlipY, true, 'normalFlipY round-trips as a real map.json field');
    C.eq(e.ormRouting && e.ormRouting.ao, 'b', 'ormRouting round-trips as a real map.json field');
    C.eq(e.persistDir, 'mossy-rock', 'persistDir is recorded so a re-save reuses the same folder');
    C.eq(typeof e.height, 'string', 'height is persisted as a PATH, never the in-memory boolean');
    C.check(p.indexOf('test-world/map.json') >= 0, 'map.json is rewritten so the paths exist');
    return round2();
  });
}

function round2(){
  //--- 2. height is written only when the material HAS one ----------------------
  //The atlas carries a flat 128 fill for materials without relief; writing that would
  //turn "no height map" into "a real, perfectly flat height map".
  const B = loadSave();
  const d = makeDirector([{ name: 'Flat', tiling: 4 }], [{ name: 'Flat' }]);
  return B.saveMaterials(d).then(() => {
    C.check(wrote(B).indexOf('test-world/materials/flat/albedo.png') >= 0, 'a material with no height still writes albedo');
    C.check(wrote(B).indexOf('test-world/materials/flat/height.png') < 0,
      'no height.png is written for a material without relief');
    C.check(!('height' in d.mapJson.materials[0]), 'and map.json does not claim a height map');
    return round3();
  });
}

function round3(){
  //--- 3. already-inside-the-project materials are left alone -------------------
  //The four starter materials load FROM the project; re-encoding them every save would
  //rewrite ~16 PNGs for nothing.
  const B = loadSave();
  const d = makeDirector([{ name: 'grass' }], [{
    name: 'grass',
    albedo: 'materials/grass/albedo.png', normal: 'materials/grass/normal.png', orm: 'materials/grass/orm.png',
  }]);
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 0, 'a material already inside the project is not rewritten');
    C.eq(wrote(B).length, 0, 'nothing is written at all');
    return round3b();
  });
}

function round3b(){
  //--- 3b. a PARAMS-ONLY edit still reaches disk --------------------------------
  //Changing just the tiling leaves the pixels alone, so the pixel-staleness check
  //early-returns — and the authoring-field write used to sit INSIDE that branch. Result:
  //editing a material's tiling, height blend or displacement scale wrote absolutely
  //nothing, and the value came back reverted on the next open. This is bug 2 as Dante
  //reported it ("all the edit saves for the textures are missing").
  const B = loadSave();
  const d = makeDirector([{ name: 'grass', tiling: 3, displacementScale: 0.7 }], [{
    name: 'grass', tiling: 8,
    albedo: 'materials/grass/albedo.png', normal: 'materials/grass/normal.png', orm: 'materials/grass/orm.png',
  }]);
  return B.saveMaterials(d).then(() => {
    const e = d.mapJson.materials[0];
    C.eq(e.tiling, 3, 'a tiling-only edit is persisted');
    C.eq(e.displacementScale, 0.7, 'so is a displacement-scale-only edit');
    C.check(wrote(B).indexOf('test-world/map.json') >= 0,
      'map.json is written even though no PNG needed re-encoding');
    C.check(wrote(B).indexOf('test-world/materials/grass/albedo.png') < 0,
      'and the pixels are still not re-encoded for a params-only change');
    return round3c();
  });
}

function round3c(){
  //--- 3c. a genuinely unchanged project writes nothing at all ------------------
  //The params write runs for every material now, so it has to be able to say "no change" —
  //otherwise every save would rewrite map.json forever.
  const B = loadSave();
  const d = makeDirector([{ name: 'grass', tiling: 8 }], [{
    name: 'grass', tiling: 8,
    albedo: 'materials/grass/albedo.png', normal: 'materials/grass/normal.png', orm: 'materials/grass/orm.png',
  }]);
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 0, 'an unchanged material reports nothing written');
    C.eq(wrote(B).length, 0, 'and map.json is not rewritten either');
    return round4();
  });
}

function round4(){
  //--- 4. paths that ESCAPE the project are copied in ---------------------------
  //This is the case Dante asked about: a texture the user could move, rename or edit
  //outside the project, breaking the world. '../' is also exactly what the pre-migration
  //test-world used for all four of its materials.
  const B = loadSave();
  const d = makeDirector(
    [{ name: 'shared rock' }, { name: 'remote' }],
    [
      { name: 'shared rock', albedo: '../shared/rock_a.png', normal: '../shared/rock_n.png', orm: '../shared/rock_o.png' },
      { name: 'remote', albedo: 'https://cdn.example/x_a.png', normal: 'https://cdn.example/x_n.png', orm: 'https://cdn.example/x_o.png' },
    ]
  );
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 2, 'both escaping materials are copied in');
    const e0 = d.mapJson.materials[0], e1 = d.mapJson.materials[1];
    C.eq(e0.albedo, 'materials/shared-rock/albedo.png', "a '../' path is replaced by a project-relative one");
    C.eq(e1.albedo, 'materials/remote/albedo.png', 'an http URL is replaced by a project-relative one');
    //As persisted: cleanMapJson drops runtime keys (_diskSnap still remembers the OLD paths).
    const all = JSON.stringify(B.cleanMapJson(d.mapJson.materials));
    C.check(all.indexOf('../') < 0, 'no path escapes the project any more');
    C.check(all.indexOf('http') < 0, 'no remote URL remains');
    return round5();
  });
}

function round5(){
  //--- 5. names collide, folders must not ---------------------------------------
  //'Rock A' and 'rock-a' slug identically; sharing a folder would have the second
  //material silently overwrite the first's textures.
  const B = loadSave();
  const d = makeDirector(
    [{ name: 'Rock A' }, { name: 'rock-a' }],
    [{ name: 'Rock A' }, { name: 'rock-a' }]
  );
  return B.saveMaterials(d).then(() => {
    const a = d.mapJson.materials[0].albedo, b = d.mapJson.materials[1].albedo;
    C.check(a !== b, 'two materials with colliding slugs get different folders');
    C.check(/materials\/rock-a\//.test(a), 'the first keeps the natural slug');
    return round6();
  });
}

function round6(){
  //--- 6. a new material must not land in an existing material's folder ---------
  const B = loadSave();
  const d = makeDirector(
    [{ name: 'grass' }, { name: 'Grass' }],
    [{ name: 'grass', albedo: 'materials/grass/albedo.png', normal: 'materials/grass/normal.png', orm: 'materials/grass/orm.png' },
     { name: 'Grass' }]
  );
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 1, 'only the unpersisted one is written');
    C.check(!/^materials\/grass\//.test(d.mapJson.materials[1].albedo),
      'the new material does NOT overwrite the existing materials/grass/ folder');
    return round7();
  });
}

function round7(){
  //--- 7. editing a material re-persists it -------------------------------------
  //updateMaterial sets _texDirty; without honouring it, an Edit would keep painting the
  //new texture while disk still held the old, and the next open would revert it.
  const B = loadSave();
  const d = makeDirector([{
    name: 'grass', _texDirty: true,
    albedo: 'materials/grass/albedo.png',
  }], [{ name: 'grass', albedo: 'materials/grass/albedo.png', normal: 'materials/grass/normal.png', orm: 'materials/grass/orm.png' }]);
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 1, 'an edited material is re-written even though its paths look fine');
    C.eq(d.materialLibrary.materials[0]._texDirty, false, 'and the dirty flag is cleared');
    return round8();
  });
}

function round8(){
  //--- 8. a re-save reuses the material's own folder -----------------------------
  //_persistDir used to be underscore-prefixed, so cleanMapJson stripped it and the slug
  //reservation had already claimed the existing folder from entry.albedo — meaning the
  //first edit after a reload wrote materials/rock-2/ next to materials/rock/, and
  //ping-ponged once per session, orphaning a full texture set each time.
  const B = loadSave();
  const d = makeDirector([{ name: 'rock', _texDirty: true }], [{
    name: 'rock', persistDir: 'rock',
    albedo: 'materials/rock/albedo.png', normal: 'materials/rock/normal.png', orm: 'materials/rock/orm.png',
  }]);
  //As the constructor hydrates it from map.json.
  d.materialLibrary.materials[0]._persistDir = d.mapJson.materials[0].persistDir;
  return B.saveMaterials(d).then(() => {
    C.eq(d.mapJson.materials[0].albedo, 'materials/rock/albedo.png',
      'a re-saved material overwrites its own folder instead of slugging a new one');
    return round9();
  });
}

function round9(){
  //--- 9. no library is a no-op, not a crash ------------------------------------
  //(A library with no atlas is no longer special: sources, not atlas bytes, are what get
  //written, so a library that never built an atlas can still persist perfectly well.)
  const B = loadSave();
  return B.saveMaterials({ mapJson: {} }).then((n) => {
    C.eq(n, 0, 'a director with no material library saves nothing');
    return B.saveMaterials({ mapUrl: '/projects/test-world/map.json',
                             mapJson: { materials: [] },
                             materialLibrary: { materials: [] } });
  }).then((n) => {
    C.eq(n, 0, 'an empty library saves nothing');
    //A material with no retained sources at all must not crash or write a corrupt PNG.
    const B2 = loadSave();
    const d = { mapUrl: '/projects/test-world/map.json',
                mapJson: { materials: [{ name: 'ghost' }] },
                materialLibrary: { materials: [{ name: 'ghost' }] } };
    return B2.saveMaterials(d).then(() => {
      C.check(Object.keys(B2._writes).every((p) => !/materials\/ghost\//.test(p)),
        'a material with no retained source images writes no PNGs');
      return round10();
    });
  });
}

function round10(){
  //--- 10. a credit / params-only edit reaches disk IN THE REAL EDITOR'S SHAPE ----------
  //"Textures don't seem to have saved URLs" — the credit link typed into a material came back
  //empty after save + reopen. In the editor the library's material list IS mapJson.materials
  //(TerrainDirector hands the array straight over), so saveMaterials' "is the entry stale?"
  //compared every field of a material WITH ITSELF, always saw no change, and wrote no map.json
  //for any edit that didn't also touch pixels. The other rounds use two separate lists, which
  //is exactly why they never saw it.
  const B = loadSave();
  const mats = [{ name: 'rock', albedo: 'materials/rock/albedo.png', normal: 'materials/rock/normal.png',
                  orm: 'materials/rock/orm.png', tiling: 8 }];
  const d = makeDirector(mats, mats);   //ONE array, as in the editor
  const mapPath = 'test-world/map.json';
  const mapOnDisk = () => B._writes[mapPath] ? JSON.parse(Buffer.from(B._writes[mapPath], 'base64').toString('utf8')) : null;
  return B.saveMaterials(d).then(() => {
    C.check(!mapOnDisk(), 'reopening and saving an untouched material writes nothing');
    mats[0].credit = { authors: ['Jane'], url: 'https://example.com/rock', license: 'CC0' };
    return B.saveMaterials(d);
  }).then(() => {
    const m = mapOnDisk();
    C.check(!!m, 'adding a credit to an existing material writes map.json');
    C.eq(m && m.materials[0].credit && m.materials[0].credit.url, 'https://example.com/rock',
      'and the credit URL is in it');
    delete B._writes[mapPath];
    mats[0].tiling = 12;
    return B.saveMaterials(d);
  }).then(() => {
    const m = mapOnDisk();
    C.eq(m && m.materials[0].tiling, 12, 'a tiling-only edit reaches disk too');
    delete B._writes[mapPath];
    return B.saveMaterials(d);
  }).then(() => {
    C.check(!mapOnDisk(), 'and a save with nothing changed still writes nothing');
    //The preview ball is a PNG data URL cached on the same object; it must never be persisted.
    mats[0].thumb = 'data:image/png;base64,' + 'A'.repeat(2000);
    return B.saveMaterials(d);
  }).then(() => {
    const m = mapOnDisk();
    C.check(!m || !('thumb' in m.materials[0]), 'a legacy/stray preview thumbnail is not written to map.json');
    C.finish();
  });
}
