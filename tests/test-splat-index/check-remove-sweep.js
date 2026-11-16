//check-remove-sweep — deleting a material must not black out the world.
//
//THE REPORT: "When I deleted a previous texture, even though I don't recall it being used
//anyplace, all the other textures suddenly went black." Three faults in the editor's delete
//(editor/src/bridge/core.js B.removeMaterial), each pinned below:
//
//  1. The id sweep round-tripped EVERY splat tile through a 2D canvas. A canvas premultiplies,
//     and a weight tile keeps its 4th weight in ALPHA — 0 almost everywhere — so R/G/B came
//     back 0: every texel lost all of its weight and drew the fallback colour. On disk, for the
//     whole world, whichever material was deleted. Tiles must round-trip BYTE-EXACT.
//  2. lib.materials IS mapJson.materials (TerrainDirector hands the array to the library), and
//     the delete spliced both — two materials gone for one.
//  3. The library was compacted before the sweep and re-bound after it. It is now compacted and
//     re-bound together, after the tiles are on disk; and a tile the sweep cannot read stops the
//     delete BEFORE anything is written.
//
//Runs the SHIPPING code: the two bridge functions are extracted from the bridge source by brace
//matching, the PNG writer is save.js's own (loaded whole) and the reader is PngDecode.js. Only
//fetch is faked, as an in-memory disk.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
let pass = 0, fail = 0;
function ok(c, msg){ if(c){ pass++; console.log('[ ok ] ' + msg); } else { fail++; console.log('[FAIL] ' + msg); } }

//--- extract `B.<name> = function(...){...};` (and plain `function name(){}`) from the bridge ---
function extract(src, head){
  const at = src.indexOf(head);
  if(at < 0) throw new Error('extract: "' + head + '" not found in the bridge — renamed?');
  let i = src.indexOf('{', at), depth = 0;
  for(; i < src.length; i++){
    const c = src[i];
    if(c === '/' && src[i + 1] === '/'){ i = src.indexOf('\n', i); continue; }
    if(c === "'" || c === '"'){ const q = c; i++; while(src[i] !== q){ if(src[i] === '\\') i++; i++; } continue; }
    if(c === '{') depth++;
    else if(c === '}'){ depth--; if(depth === 0) break; }
  }
  return src.slice(at, i + 1) + ';\n';
}

//--- the sandbox: real save.js (for _encodePngRGBA) + real PngDecode -----------------------
const disk = {};        //write-space path → PNG bytes
let writes = 0;
function sandbox(){
  const sb = {
    console: { log(){}, warn(){}, error(){}, info(){} },
    Promise, JSON, Object, Array, Date, Error, Math, isFinite, String, Number, Uint8Array,
    Uint8ClampedArray, Uint32Array, Float32Array, ArrayBuffer, DataView,
    Blob, Response, CompressionStream, DecompressionStream, TextEncoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    unescape: (s) => s, encodeURIComponent: (s) => s, URLSearchParams,
    document: { createElement(){ throw new Error('a canvas was used — the sweep must not touch one'); } },
  };
  //The library builds a parameter DataTexture on construction; nothing here renders it.
  sb.THREE = {
    RGBAFormat: 1, FloatType: 2, NearestFilter: 3, ClampToEdgeWrapping: 4,
    DataTexture: function(data, w, h){ this.image = { data, width: w, height: h }; this.dispose = function(){}; },
  };
  sb.window = sb;
  sb.location = { search: '', pathname: '/editor/' };
  sb.sessionStorage = sb.localStorage = { getItem: () => null, setItem(){}, removeItem(){} };
  sb.fetch = (url, o) => {
    if(url === '/editor-api/write-file'){
      const body = JSON.parse(o.body);
      disk[body.path] = new Uint8Array(Buffer.from(body.base64, 'base64'));
      writes++;
      return Promise.resolve({ ok: true, status: 200 });
    }
    //A read is a FETCH-space URL; the disk is keyed in WRITE space. The dev server maps one to
    //the other, so the fake does too — through the editor's own one legal bridge.
    const key = sb.ALandEditor.writePathFromUrl(url);
    const bytes = disk[key];
    if(!bytes) return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
    return Promise.resolve({ ok: true, status: 200,
      arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) });
  };
  vm.createContext(sb);
  sb.ALand = { runtime: { streaming: {}, layers: {} }, core: {} };
  for(const f of ['src/js/runtime/shading/MaterialLibrary.js', 'src/js/runtime/streaming/PngDecode.js',
                  'editor/src/project.js', 'editor/src/project-file.js', 'editor/src/save.js']){
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sb, { filename: f });
  }
  const bridge = fs.readdirSync(path.join(ROOT, 'editor/src/bridge')).filter(f => f.endsWith('.js'))
    .map(f => fs.readFileSync(path.join(ROOT, 'editor/src/bridge', f), 'utf8')).join('\n');
  const code = '(function(B){\n' +
    extract(bridge, 'B.removeMaterial = function') +
    extract(bridge, 'B.remapSplatIndexTile = function') +
    extract(bridge, 'function _putTilePng(') +
    '})(window.ALandEditor);';
  vm.runInContext(code, sb, { filename: 'bridge-extract.js' });
  return sb;
}

const sb = sandbox();
const B = sb.ALandEditor;
const ML = sb.ALand.runtime.MaterialLibrary;
const EMPTY = 255, T = 4;   //4x4 tiles

//--- a world: 3 materials, one lod, 2 tiles; tiles written by the REAL encoder -----------
const HALVES = { splat: 'tiles/splat', splat2: 'tiles/splat2', splatIdx: 'tiles/splat-idx', splatIdx2: 'tiles/splat-idx2' };
function tilePath(half, x){ return B.projectPath(HALVES[half] + '/0/' + x + '_0.png'); }
//Every texel paints grass(0) 200 + rock(2) 55 — ALPHA (the 4th weight) is 0, the case the
//canvas destroyed. Material 1 ('dirt') is painted NOWHERE, exactly like the report.
function tileData(){
  const n = T * T, w = new Uint8Array(n * 4), w2 = new Uint8Array(n * 4),
        idx = new Uint8Array(n * 4).fill(EMPTY), idx2 = new Uint8Array(n * 4).fill(EMPTY);
  for(let t = 0; t < n; t++){ w[t*4] = 200; w[t*4+1] = 55; idx[t*4] = 0; idx[t*4+1] = 2; }
  return { splat: w, splat2: w2, splatIdx: idx, splatIdx2: idx2 };
}
function writeWorld(){
  const jobs = [];
  for(let x = 0; x < 2; x++){
    const d = tileData();
    Object.keys(HALVES).forEach(h => jobs.push(B._encodePngRGBA(d[h], T, T).then(png => { disk[tilePath(h, x)] = png; })));
  }
  return Promise.all(jobs);
}
function readTile(half, x){ return sb.ALand.runtime.streaming.decodePngRGBA(disk[tilePath(half, x)]); }

function makeDirector(){
  const materials = [{ name: 'grass' }, { name: 'dirt' }, { name: 'rock' }];
  const mapJson = {
    bounds: { size: [2 * T, T] },
    sources: { splatIdx: { url: 'tiles/splat-idx/{lod}/{x}_{y}.png', tileSize: T, maxLod: 0 } },
    materials,                                   //the SAME array the library holds — as in the editor
    layers: [{ channelMap: { r: 'dirt', g: 'grass' } }],
  };
  const lib = new ML(materials, '');
  const urls = { splat: HALVES.splat, splat2: HALVES.splat2, splatIdx: HALVES.splatIdx, splatIdx2: HALVES.splatIdx2 };
  const d = { mapJson, materialLibrary: lib, refreshes: 0, writesAtRefresh: -1,
    _urlForTile: (name, lod, x, y) => B.projectUrl(urls[name] + '/' + lod + '/' + x + '_' + y + '.png'),
    refreshMaterials(){ this.refreshes++; this.writesAtRefresh = writes; this.countAtRefresh = lib.materials.length; } };
  B.director = d;
  return d;
}

//--- 1. the happy path ---------------------------------------------------------------
writeWorld().then(() => {
  const d = makeDirector();
  const lib = d.materialLibrary;
  let libDuringSweep = null;
  return B.removeMaterial(1, () => { if(libDuringSweep === null) libDuringSweep = lib.materials.length; }).then(res => {
    ok(res && res.tiles === 2, 'the delete reports both tiles rewritten');
    ok(libDuringSweep === 3, 'the library is untouched while the sweep runs (compacted after it)');
    ok(d.refreshes === 1 && d.writesAtRefresh === writes, 'patches re-bound once, after every tile is on disk');
    ok(lib.materials.map(m => m.name).join(',') === 'grass,rock',
       'exactly ONE material is gone (was: the shared list was spliced twice)');
    ok(d.mapJson.materials === lib.materials && d.mapJson.materials.length === 2, 'map.json lists the same two');
    ok(!('r' in d.mapJson.layers[0].channelMap) && d.mapJson.layers[0].channelMap.g === 'grass',
       'a legacy channelMap entry naming the dead material is dropped, others kept');
    return Promise.all([readTile('splat', 0), readTile('splatIdx', 0), readTile('splat', 1)]);
  }).then(([w, idx, w1]) => {
    ok(w.data[0] === 200 && w.data[1] === 55 && w.data[3] === 0,
       'weights survive BYTE-EXACT where alpha is 0 (canvas premultiply wrote 0,0,0,0 here)');
    let allSame = true;
    for(let t = 0; t < T * T; t++) if(w1.data[t*4] !== 200 || w1.data[t*4+1] !== 55) allSame = false;
    ok(allSame, 'on every texel of every tile');
    ok(idx.data[0] === 0 && idx.data[1] === 1 && idx.data[2] === EMPTY,
       'ids renumber: grass stays 0, rock 2 → 1, empty stays empty');
  });
}).then(() => {
  //--- 2. a tile the sweep cannot read stops the delete with NOTHING written -------------
  return writeWorld().then(() => {
    disk[tilePath('splat2', 1)] = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);   //not decodable RGBA
    const d = makeDirector();
    const before = writes;
    const snapshot = Buffer.from(disk[tilePath('splatIdx', 0)]).toString('hex');
    return B.removeMaterial(1).then(
      () => ok(false, 'a delete over an unreadable tile must reject'),
      () => {
        ok(true, 'a delete over an unreadable tile rejects');
        ok(writes === before, 'and writes nothing — the validation pass runs before any rewrite');
        ok(Buffer.from(disk[tilePath('splatIdx', 0)]).toString('hex') === snapshot, 'the earlier tiles are untouched');
        ok(d.materialLibrary.materials.length === 3 && d.refreshes === 0, 'and the library is unchanged');
      });
  });
}).then(() => {
  //--- 3. a sparse pyramid (tile not on disk) is skipped, not an error ---------------------
  return writeWorld().then(() => {
    Object.keys(HALVES).forEach(h => { delete disk[tilePath(h, 1)]; });
    const d = makeDirector();
    return B.removeMaterial(1).then(res => {
      ok(res && res.tiles === 1, 'a tile with no halves on disk is skipped, the rest are rewritten');
      ok(d.materialLibrary.materials.length === 2, 'and the delete completes');
    });
  });
}).then(() => {
  console.log('');
  console.log(fail ? `✗ check-remove-sweep: ${pass} passed, ${fail} failed` : `✓ check-remove-sweep: ${pass} passed, 0 failed`);
  process.exit(fail ? 1 : 0);
}).catch(e => { console.log('[FAIL] threw: ' + (e && e.stack || e)); process.exit(1); });
