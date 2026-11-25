//check-material-atlas — the material atlas must not throw away resolution, and a flat
//height map must not count as relief.
//
//TWO BUGS THIS ENCODES, both reported by Dante against the per-texel splat-index branch:
//
//  1. "Textures seem to be using the lowest resolution every time. They're blurry."
//     MaterialLibrary sized its four DataArrayTextures from MATERIAL 0's image and threw if
//     any other material disagreed. Every scaffolded world ships 64x64 flat-colour
//     placeholders (src/python/new-world.py MATERIAL_RESOLUTION) as materials 0-3, so the
//     whole world was pinned at 64x64 and every 2048² import was drawImage'd down to it.
//     No code path ever grew _w. The atlas now takes the MAX over every map of every
//     material, and addMaterial/updateMaterial grow it when a bigger map arrives.
//
//  2. "The blending between percents of each texture seems binary."
//     The scaffold's materials/<name>/height.png is a constant mid-grey 128 that decodes
//     perfectly well, so hasHeight was 1 and heightBlend resolved to 0.3 — switching the
//     shader's height-blend block on for materials with no relief at all. Every such
//     material scores the same constant height, the height term cancels, and the blend
//     degenerates into a hard argmax on coverage. A constant height map is now recognised
//     as "no height map", which is also what users uploading flat maps will hit.
//
//Pure Node: MaterialLibrary touches THREE and document only inside methods, so both are
//stubbed and the REAL file is loaded.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function check(cond, msg){ if(cond){ pass++; console.log('[ ok ] ' + msg); } else { fail++; console.log('[FAIL] ' + msg); } }
function eq(got, want, msg){ check(got === want, msg + (got === want ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`)); }
//heightBlend/tiling/dispScale live in Float32Arrays, so 0.3 comes back as 0.30000001192.
//Exactness is not the claim for those — the value is.
function near(got, want, msg){
  const ok = Math.abs(got - want) < 1e-6;
  check(ok, msg + (ok ? '' : ` (got ${got}, want ${want})`));
}

//--- stubs ---------------------------------------------------------------------
const THREE = {
  RGBAFormat: 'RGBAFormat', RedFormat: 'RedFormat', UnsignedByteType: 'UnsignedByteType', FloatType: 'FloatType',
  LinearFilter: 'LinearFilter', NearestFilter: 'NearestFilter',
  LinearMipmapLinearFilter: 'LinearMipmapLinearFilter',
  ClampToEdgeWrapping: 'ClampToEdgeWrapping', RepeatWrapping: 'RepeatWrapping',
  NoColorSpace: 'NoColorSpace', SRGBColorSpace: 'SRGBColorSpace',
  DataTexture: function(data, w, h){ this.image = { data, width: w, height: h }; this.dispose = function(){}; },
  DataArrayTexture: function(data, w, h, d){
    this.image = { data, width: w, height: h, depth: d };
    this.dispose = function(){ this.disposed = true; };
  },
};

//A decoded source image. `at(i, n)` gives its RGB for texel i of n, so a map can be a flat
//colour (the placeholder case) or genuinely varying (the real-relief case).
function img(w, h, at){
  return { width: w, height: h, naturalWidth: w, naturalHeight: h, _at: at || (() => [128, 128, 128]) };
}
const flat = (w, h, v = 128) => img(w, h, () => [v, v, v]);
const varying = (w, h) => img(w, h, (i, n) => [(i * 37) % 256, (i * 11) % 256, (i * 5) % 256]);

//Canvas stub that honours the requested destination size — the rescale under test.
const document = {
  createElement(tag){
    if(tag !== 'canvas') return {};
    const cv = { width: 1, height: 1 };
    let buf = null;
    const ctx = {
      clearRect(){ buf = null; },
      drawImage(image){
        const n = cv.width * cv.height;
        buf = new Uint8ClampedArray(n * 4);
        for(let i = 0; i < n; i++){
          const px = image._at ? image._at(i, n) : [128, 128, 128];
          buf[i * 4] = px[0]; buf[i * 4 + 1] = px[1]; buf[i * 4 + 2] = px[2]; buf[i * 4 + 3] = 255;
        }
      },
      getImageData(x, y, w, h){ return { data: buf || new Uint8ClampedArray(w * h * 4) }; },
    };
    cv.getContext = () => ctx;
    return cv;
  },
};

function loadML(){
  const ALand = { core: {}, runtime: {} };
  const src = fs.readFileSync(path.join(ROOT, 'src/js/runtime/shading/MaterialLibrary.js'), 'utf8');
  new Function('ALand', 'THREE', 'document', 'console', 'window', src)(
    ALand, THREE, document, { info(){}, warn(){}, error(){} }, {});
  return ALand.runtime.MaterialLibrary;
}

//A library whose _loadImage resolves from a fixture table instead of the network.
//`images[path]` = a source image, or a thrown-for path if absent.
function makeLib(ML, materials, images){
  const lib = new ML(materials, '');
  lib._loadImage = (url) => images[url]
    ? Promise.resolve(images[url])
    : Promise.reject(new Error('404 ' + url));
  return lib;
}

const ML = loadML();

//--- 1. pure helpers -----------------------------------------------------------
{
  //_isConstantMap folded into _heightRange — "holds no information" is the degenerate end of
  //"how much range does this map use", and the shader needs the range anyway to normalize by.
  //Full coverage of the measurement lives in check-height-blend.js; this is the relief verdict.
  const constant = new Uint8Array([9, 9, 9, 255, 9, 9, 9, 255, 9, 9, 9, 255]);
  check(ML._heightRange(constant) === null, 'a single-valued layer carries no relief');
  check(ML._heightRange(new Uint8Array(0)) === null, 'nor an empty one (degenerate, must not crash)');

  const s = ML._maxSize({ albedo: img(512, 512), normal: img(2048, 1024), orm: null });
  eq(s.w, 2048, '_maxSize takes the widest map in the set');
  eq(s.h, 1024, 'and the tallest, independently');
  eq(ML._maxSize({}), null, '_maxSize of an empty set is null');

  eq(ML._TILING_DEFAULT, 8, 'the tiling default is a single shared constant (was 4 here, 8 everywhere else)');
}

//--- 2. the atlas takes the LARGEST material, not material 0 -------------------
//This is bug 1 exactly: the 64x64 placeholders come FIRST.
{
  const images = {
    'p/albedo.png': flat(64, 64, 100), 'p/normal.png': flat(64, 64), 'p/orm.png': flat(64, 64),
    'r/albedo.png': varying(2048, 2048), 'r/normal.png': varying(2048, 2048), 'r/orm.png': varying(2048, 2048),
  };
  const mats = [
    { name: 'grass', albedo: 'p/albedo.png', normal: 'p/normal.png', orm: 'p/orm.png' },
    { name: 'rock',  albedo: 'r/albedo.png', normal: 'r/normal.png', orm: 'r/orm.png' },
  ];
  const lib = makeLib(ML, mats, images);
  return lib.load().then(() => {
    eq(lib._w, 2048, 'the atlas sizes to the LARGEST material, not to material 0');
    eq(lib._h, 2048, 'in both dimensions');
    check(lib.ready, 'mixed resolutions no longer throw');
    eq(lib._albedoData.length, 2048 * 2048 * 4 * 2, 'the packed buffer covers both layers at the new size');
    return round3();
  });
}

function round3(){
  //--- 3. a CONSTANT height map is not relief ----------------------------------
  const images = {
    'a.png': flat(8, 8, 50), 'n.png': flat(8, 8), 'o.png': flat(8, 8),
    'flat-h.png': flat(8, 8, 128),      //the scaffold's placeholder
    'real-h.png': varying(8, 8),
  };
  const mats = [
    { name: 'placeholder', albedo: 'a.png', normal: 'n.png', orm: 'o.png', height: 'flat-h.png', heightBlend: 0.3 },
    { name: 'real',        albedo: 'a.png', normal: 'n.png', orm: 'o.png', height: 'real-h.png', heightBlend: 0.3 },
  ];
  const lib = makeLib(ML, mats, images);
  return lib.load().then(() => {
    eq(lib.hasHeight[0], 0, 'a flat/constant height map does NOT count as relief');
    eq(lib.heightBlend[0], 0, 'so height blending stays off for it, even with heightBlend 0.3 in map.json');
    eq(lib.hasHeight[1], 1, 'a height map that actually varies does count');
    near(lib.heightBlend[1], 0.3, 'and keeps its blend strength');
    //paramsTex.g is what the shader gates the height-blend block on.
    const p = lib.paramsTex.image.data;
    eq(p[1], 0, 'paramsTex publishes 0 strength for the flat-height material');
    near(p[5], 0.3, 'and 0.3 for the real one');
    return round4();
  });
}

function round4(){
  //--- 4. importing a bigger material GROWS the atlas ---------------------------
  //Without this, addMaterial rescaled the newcomer DOWN to the incumbent placeholders'
  //size and there was no path that ever grew _w.
  const images = { 'a.png': flat(64, 64, 77), 'n.png': flat(64, 64), 'o.png': flat(64, 64) };
  const mats = [{ name: 'grass', albedo: 'a.png', normal: 'n.png', orm: 'o.png' }];
  const lib = makeLib(ML, mats, images);
  return lib.load().then(() => {
    eq(lib._w, 64, 'starts at the placeholder size');
    const idx = lib.addMaterial({ name: 'Imported' },
      { albedo: varying(1024, 1024), normal: varying(1024, 1024), orm: varying(1024, 1024) });
    eq(idx, 1, 'the import lands at the next index');
    eq(lib._w, 1024, 'the atlas GROWS to the import rather than crushing it');
    eq(lib._albedoData.length, 1024 * 1024 * 4 * 2, 'and both layers are re-packed at the new size');
    //The incumbent must be re-rasterized from its OWN source, not upscaled from stale bytes —
    //and it is a flat colour, so every texel of layer 0 must still be exactly that colour.
    eq(lib._albedoData[0], 77, 'the existing material is re-rasterized, not lost');
    eq(lib._albedoData[1024 * 1024 * 4 - 4], 77, 'across the whole of its layer');
    eq(lib.materials.length, 2, 'both materials are present');
    eq(lib.tiling[0], 8, 'the incumbent keeps its params through the resize');

    //A smaller import never shrinks the atlas (the budget can; see round 8 — that is the
    //only thing that may).
    lib.addMaterial({ name: 'Small' }, { albedo: flat(32, 32, 5), normal: flat(32, 32), orm: flat(32, 32) });
    eq(lib._w, 1024, 'a smaller import does not shrink the atlas');
    return round5();
  });
}

function round5(){
  //--- 5. one bad path degrades ONE material, not the whole world ---------------
  //albedo/normal/orm used to reject, so a single 404 took down Promise.all and with it
  //every texture in the world. That is reachable from a map.json written by any path other
  //than saveMaterials, which could carry `"height": true` and no albedo at all.
  const images = { 'good-a.png': flat(16, 16, 200), 'good-n.png': flat(16, 16), 'good-o.png': flat(16, 16) };
  const mats = [
    { name: 'good', albedo: 'good-a.png', normal: 'good-n.png', orm: 'good-o.png' },
    { name: 'broken', albedo: 'missing.png', normal: 'missing.png', orm: 'missing.png' },
  ];
  const lib = makeLib(ML, mats, images);
  return lib.load().then(() => {
    check(lib.ready, 'the library still loads when one material 404s');
    eq(lib.materials.length, 2, 'the broken material is kept, not dropped');
    eq(lib._albedoData[0], 200, "the good material's pixels are intact");
    //Neutral albedo fill is grey 128 (see _rasterizeLayer).
    eq(lib._albedoData[16 * 16 * 4], 128, 'the broken one falls back to the neutral grey fill');
    return round6();
  });
}

function round6(){
  //--- 6. the ceiling holds ------------------------------------------------------
  //One oversized import must not silently dictate a multi-gigabyte budget for every layer.
  const cap = ML.MAX_ATLAS_RESOLUTION;
  const images = { 'a.png': flat(cap * 2, cap * 2), 'n.png': flat(8, 8), 'o.png': flat(8, 8) };
  const lib = makeLib(ML, [{ name: 'huge', albedo: 'a.png', normal: 'n.png', orm: 'o.png' }], images);
  return lib.load().then(() => {
    eq(lib._w, cap, 'an oversized material is clamped to MAX_ATLAS_RESOLUTION');
    check(ML.vramEstimateMB(2048, 2048, 13) > 1000, 'the VRAM estimate reports 13 x 2048² as >1GB (it is ~1.16GB)');

    //--- 7. an all-broken library degrades instead of throwing -------------------
    const dead = makeLib(ML, [{ name: 'x', albedo: 'nope.png', normal: 'nope.png', orm: 'nope.png' }], {});
    return dead.load().then(() => {
      check(dead.ready, 'a library whose every map 404s still resolves rather than rejecting');
      eq(dead._w, 1, 'and falls back to a 1x1 neutral atlas');
      return round8();
    });
  });
}

function round8(){
  //--- 8. the atlas fits a GPU BYTE budget, not just an edge ceiling -------------
  //"The 32nd texture broke the page." Each of the four arrays is ONE texture of w*h*4*n bytes,
  //and a browser refuses a single texture past a fixed size (Chromium/ANGLE: 1 GiB of level 0,
  //measured; D3D11 up to 2 GiB). One 4K map makes every layer 4K, and 4096² x 4 x 32 is exactly
  //2 GiB — the import failed the whole array, which samples black or loses the context.
  const allow = ML._arrayAllowance();
  check(allow <= 1024 * 1024 * 1024 * 3 / 4, 'one array plus its mip tail stays under the 1 GiB browser cap');

  const big = ML._fitAtlas(4096, 4096, 32);
  check(big.limited, '32 materials at 4096² do not fit as-is');
  check(big.w * big.h * 4 * 32 <= allow, 'the fitted atlas does (' + big.w + 'x' + big.h + ')');
  eq(big.w % 64, 0, 'a scaled edge snaps to a multiple of 64');
  eq(big.w, big.h, 'and keeps the aspect');

  const ok31 = ML._fitAtlas(2048, 2048, 31);
  check(!ok31.limited && ok31.w === 2048, 'a world that already worked (31 x 2048²) keeps full resolution');
  check(!ML._fitAtlas(2048, 2048, 36).limited, '36 materials at 2048² fit the default budget');
  check(ML._fitAtlas(2048, 2048, 37).limited, 'the 37th is where it starts to scale');
  check(ML.vramEstimateMB(big.w, big.h, 32) <= ML.ATLAS_BUDGET_MB, 'the fitted total respects ATLAS_BUDGET_MB');

  const wide = ML._fitAtlas(4096, 2048, 64);
  check(Math.abs(wide.w - 2 * wide.h) <= 64, 'a non-square atlas keeps its 2:1 aspect, to one 64-texel snap (' + wide.w + 'x' + wide.h + ')');

  //Live: shrink the ceiling so three 64² layers fit and four do not, rather than allocating
  //gigabytes in a test.
  const saved = ML.MAX_ARRAY_BYTES;
  ML.MAX_ARRAY_BYTES = 64 * 64 * 4 * 3;
  const images = {};
  const mats = [];
  for(let i = 0; i < 3; i++){
    images['a' + i] = flat(64, 64, 10 + i); images['n' + i] = flat(64, 64); images['o' + i] = flat(64, 64);
    mats.push({ name: 'm' + i, albedo: 'a' + i, normal: 'n' + i, orm: 'o' + i });
  }
  const lib = makeLib(ML, mats, images);
  return lib.load().then(() => {
    eq(lib._w, 64, 'three 64² materials load at full size inside the budget');
    const idx = lib.addMaterial({ name: 'fourth' }, { albedo: flat(64, 64, 99), normal: flat(64, 64), orm: flat(64, 64) });
    eq(idx, 3, 'the import that tips the budget still lands');
    check(lib._w < 64 && lib._w * lib._h * 4 * 4 <= ML.MAX_ARRAY_BYTES, 'and the atlas shrinks to fit (' + lib._w + ')');
    eq(lib._albedoData.length, lib._w * lib._h * 4 * 4, 'all four layers are packed at the fitted size');
    eq(lib.albedoArray.image.depth, 4, 'the GPU array holds every material');
    eq(lib._albedoData[0], 10, 'material 0 is re-rasterized from its own source');
    eq(lib._albedoData[lib._w * lib._h * 4 * 3], 99, 'the new material is in its own layer');
    eq(lib.paramsTex.image.width, 4, 'the param table covers the new material');

    lib.removeMaterial(1);
    eq(lib._w, 64, 'deleting a material gives the survivors their resolution back');
    eq(lib._albedoData[lib._w * lib._h * 4 * 2], 99, 'and the survivors are in their compacted layers');
    ML.MAX_ARRAY_BYTES = saved;
    return round9();
  });
}

function round9(){
  //--- 9. the height array is ONE channel unless something glows -----------------
  //Height is .r and nothing else, so a library with no emissive map ships the height array as
  //R8: a quarter of one of the four arrays. Emissive colour rides in G/B/A (terrain.frag
  //sampleHexEmissive), so the first emissive material turns it back into RGBA8, and removing
  //the last one hands the bytes back.
  const L13 = { color: 4, height: 1 };
  eq(ML._fitAtlas(2048, 2048, 36).limited, false, 'no layout = the legacy four-RGBA8 arithmetic (36 at 2048² still fit)');
  check(!ML._fitAtlas(2048, 2048, 44, L13).limited, 'with R8 height, 44 materials at 2048² fit the default budget');
  check(ML._fitAtlas(2048, 2048, 45, L13).limited, 'and the 45th is where it starts to scale');
  const v13 = ML.vramEstimateMB(2048, 2048, 30, L13), v16 = ML.vramEstimateMB(2048, 2048, 30);
  near(v13 / v16, 13 / 16, 'the estimate counts R8 height at a quarter (30 x 2048²: ' + v16.toFixed(0) + ' → ' + v13.toFixed(0) + ' MB)');
  const vKtx = ML.vramEstimateMB(2048, 2048, 30, { color: 1, height: 1 });
  check(vKtx < 800, 'BC7/ASTC colour + R8 height: 30 x 2048² under 800 MB (' + vKtx.toFixed(0) + ' MB)');

  const relief = (w, h) => img(w, h, (i) => { const v = 40 + (i * 7) % 160; return [v, v, v]; });
  const images = {};
  const mats = [];
  for(let i = 0; i < 2; i++){
    images['a' + i] = flat(16, 16, 50 + i); images['h' + i] = relief(16, 16);
    mats.push({ name: 'm' + i, albedo: 'a' + i, height: 'h' + i });
  }
  const lib = makeLib(ML, mats, images);
  return lib.load().then(() => {
    eq(lib._heightStride, 1, 'no emissive map: the height array is R8');
    eq(lib.heightArray.format, 'RedFormat', 'uploaded as RedFormat');
    eq(lib.heightArray.unpackAlignment, 1, 'with unpadded rows');
    eq(lib._heightData.length, 16 * 16 * 2, 'one byte per texel per layer on the CPU too');
    eq(lib._heightData[16 * 16 + 5], 40 + (5 * 7) % 160, "and those bytes ARE the height map's R channel");
    eq(lib.albedoArray.format, 'RGBAFormat', 'albedo stays RGBA8');
    const before = Array.from(lib._heightData.subarray(0, 256));

    lib.addMaterial({ name: 'lava' }, { albedo: flat(16, 16, 9), height: relief(16, 16), emissive: flat(16, 16, 200) });
    eq(lib._heightStride, 4, 'the first emissive material turns it into RGBA8');
    eq(lib.heightArray.format, 'RGBAFormat', 'uploaded as RGBA8');
    eq(lib._heightData.length, 16 * 16 * 4 * 3, 'four bytes per texel, every layer');
    eq(lib._heightData[2 * 256 * 4 + 1], 200, "the emissive colour is in the new layer's G");
    check(before.every((v, i) => lib._heightData[i * 4] === v), "and every layer's R is the same height as before");

    lib.removeMaterial(2);
    eq(lib._heightStride, 1, 'removing the last emissive material hands the bytes back (R8 again)');
    check(before.every((v, i) => lib._heightData[i] === v), 'with the heights unchanged');

    lib.updateMaterial(0, {}, { emissive: flat(16, 16, 120) });
    eq(lib._heightStride, 4, 'an Update that adds an emissive map switches to RGBA8 too');
    eq(lib._heightData[1], 120, 'and its colour lands in G');
    lib.updateMaterial(0, { clearEmissive: true }, {});
    eq(lib._heightStride, 1, 'clearing it switches back');
    check(before.every((v, i) => lib._heightData[i] === v), 'heights unchanged through all of it');
    finish();
  });
}

function finish(){
  console.log('');
  console.log(fail ? `${fail} check(s) FAILED` : `all ${pass} checks passed`);
  process.exit(fail ? 1 : 0);
}
