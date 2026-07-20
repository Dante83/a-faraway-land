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
//  * MaterialLibrary.load THROWS if the materials on disk disagree about resolution. So
//    what gets written is the RASTERIZED ATLAS LAYER (already rescaled to the library's
//    _w/_h by addMaterial), never the original file. Writing a 2048² import into a world
//    whose other materials are 64² would make the world fail to open at all.
//  * A path that escapes the project ('../shared/rock.png') or points at a server is
//    exactly the fragility being fixed — those get copied IN, not left alone.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

function loadSave(){
  const writes = {};
  const sandbox = {
    console: { log(){}, warn(){}, error(){}, info(){} },
    Promise, JSON, Object, Array, Date, Error, Math, isFinite, String, Number,
    Float32Array, Uint8Array, Uint32Array, ArrayBuffer,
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
  for(const f of ['editor/src/project.js', 'editor/src/project-file.js', 'editor/src/save.js']){
    vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, f), 'utf8'), sandbox);
  }
  const B = sandbox.window.ALandEditor;
  B._writes = writes;
  return B;
}

//A director whose MaterialLibrary holds `mats`, with a built atlas at w×h.
function makeDirector(mats, mapMaterials, w = 4, h = 4){
  const bpl = w * h * 4;
  const n = mats.length;
  const fill = (byte) => { const a = new Uint8Array(bpl * n); a.fill(byte); return a; };
  return {
    mapUrl: '/projects/test-world/map.json',
    mapJson: { version: '0.1.0', materials: mapMaterials },
    materialLibrary: {
      materials: mats,
      _w: w, _h: h,
      _albedoData: fill(11), _normalData: fill(22), _ormData: fill(33), _heightData: fill(128),
    },
  };
}

const wrote = (B) => Object.keys(B._writes).sort();

//--- 1. an imported material is written into the project -------------------------
{
  const B = loadSave();
  //As importMaterial leaves it: in the library, and in map.json with NO texture paths.
  const mats = [{ name: 'Mossy Rock', tiling: 6, heightBlend: 0.4, height: true }];
  const d = makeDirector(mats, [{ name: 'Mossy Rock', surfaceType: 'rock' }]);
  return B.saveMaterials(d).then((n) => {
    C.eq(n, 1, 'one material written');
    const p = wrote(B);
    for(const m of ['albedo', 'normal', 'orm', 'height']){
      C.check(p.indexOf('test-world/materials/mossy-rock/' + m + '.png') >= 0,
        `the ${m} map is written into <project>/materials/`);
    }
    const e = d.mapJson.materials[0];
    C.eq(e.albedo, 'materials/mossy-rock/albedo.png', 'map.json records a project-relative albedo path');
    C.eq(e.orm, 'materials/mossy-rock/orm.png', 'map.json records the orm path');
    C.eq(e.tiling, 6, 'authoring fields ride along (tiling)');
    C.eq(e.heightBlend, 0.4, 'authoring fields ride along (heightBlend)');
    C.eq(e.surfaceType, 'rock', 'existing acoustic metadata is preserved, not clobbered');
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
    const all = JSON.stringify(d.mapJson.materials);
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
  //--- 8. no library / no atlas is a no-op, not a crash -------------------------
  const B = loadSave();
  return B.saveMaterials({ mapJson: {} }).then((n) => {
    C.eq(n, 0, 'a director with no material library saves nothing');
    return B.saveMaterials(makeDirector([{ name: 'x' }], [{ name: 'x' }]) &&
      { mapUrl: '/projects/test-world/map.json', mapJson: { materials: [] },
        materialLibrary: { materials: [{ name: 'x' }] } });   //atlas never built
  }).then((n) => {
    C.eq(n, 0, 'a library whose atlas was never built saves nothing');
    C.finish();
  });
}
