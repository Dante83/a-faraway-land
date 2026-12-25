//check-emissive — terrain emissive maps (2026-10-14).
//
//The emissive map used to be stored and saved but never reach the shader. It now rides in the
//HEIGHT array's spare G/B/A (every height reader takes .r only, and the terrain has no sampler
//to spare for a fifth array), and its strength in nits rides in paramsTex row 2. These check
//the packing leaves height alone, that the flag and strength reach row 2, and that the shader
//reads what the library writes.

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function check(cond, msg, detail){
  if(cond){ pass++; console.log('[ ok ] ' + msg); }
  else { fail++; console.log('[FAIL] ' + msg + (detail != null ? ' — ' + detail : '')); }
}

//--- stubs (same shape as check-height-blend) --------------------------------------
const THREE = {
  RGBAFormat: 'RGBAFormat', UnsignedByteType: 'UnsignedByteType', FloatType: 'FloatType',
  LinearFilter: 'LinearFilter', NearestFilter: 'NearestFilter', LinearMipmapLinearFilter: 'LinearMipmapLinearFilter',
  ClampToEdgeWrapping: 'ClampToEdgeWrapping', RepeatWrapping: 'RepeatWrapping',
  NoColorSpace: 'NoColorSpace', SRGBColorSpace: 'SRGBColorSpace',
  DataTexture: function(data, w, h){ this.image = { data, width: w, height: h }; this.dispose = function(){}; },
  DataArrayTexture: function(data, w, h, d){ this.image = { data, width: w, height: h, depth: d }; this.dispose = function(){}; }
};
function img(w, h, at){ return { width: w, height: h, naturalWidth: w, naturalHeight: h, _at: at }; }
const document = {
  createElement(){
    const cv = { width: 1, height: 1 };
    let buf = null;
    const ctx = {
      clearRect(){ buf = null; },
      drawImage(image){
        const n = cv.width * cv.height;
        buf = new Uint8ClampedArray(n * 4);
        for(let i = 0; i < n; i++){
          const px = image._at ? image._at(i, n) : [128, 128, 128];
          buf[i*4] = px[0]; buf[i*4+1] = px[1]; buf[i*4+2] = px[2]; buf[i*4+3] = 255;
        }
      },
      getImageData(x, y, w, h){ return { data: buf || new Uint8ClampedArray(w * h * 4) }; }
    };
    cv.getContext = () => ctx;
    return cv;
  }
};
const ALand = { core: {}, runtime: {} };
new Function('ALand', 'THREE', 'document', 'console', 'window',
  fs.readFileSync(path.join(ROOT, 'src/js/runtime/shading/MaterialLibrary.js'), 'utf8'))(
  ALand, THREE, document, { info(){}, warn(){}, error(){} }, {});
const ML = ALand.runtime.MaterialLibrary;

//--- 1. the rasterize packs emissive into height G/B/A, and leaves R alone -----------
{
  const lib = new ML([], '');
  const height = img(4, 4, (i) => [60 + i * 8, 60 + i * 8, 60 + i * 8]);
  const lava = img(4, 4, () => [255, 96, 10]);
  const a = lib._rasterizeLayer({ height, emissive: lava }, {}, 4, 4);
  const b = lib._rasterizeLayer({ height }, {}, 4, 4);
  check(a.hasEmissive === true && b.hasEmissive === false, 'the layer reports whether it carries an emissive map');
  let rSame = true, gba = true, zero = true;
  for(let i = 0; i < 16; i++){
    if(a.hData[i*4] !== b.hData[i*4] || a.hData[i*4] !== 60 + i * 8) rSame = false;
    if(a.hData[i*4+1] !== 255 || a.hData[i*4+2] !== 96 || a.hData[i*4+3] !== 10) gba = false;
    if(b.hData[i*4+1] || b.hData[i*4+2] || b.hData[i*4+3]) zero = false;
  }
  check(rSame, 'height (R) is untouched by the emissive packing');
  check(gba, 'emissive RGB lands in G/B/A');
  check(zero, 'no emissive map → G/B/A are 0 (black emits nothing)');
  check(a.heightLo === b.heightLo && a.heightHi === b.heightHi && a.hasHeight === b.hasHeight,
        'the measured height range is the same with or without emissive');
}

//--- 2. strength reaches paramsTex row 2, and only where there is a map ---------------
{
  const N = ML.DEFAULT_EMISSIVE_NITS;
  check(ML.emissiveNitsOf({ _hasEmissive: true }) === N, `an emissive map with no strength set glows at ${N} nits`);
  check(ML.emissiveNitsOf({ _hasEmissive: true, emissiveIntensity: 2500 }) === 2500, 'a set strength is used as is');
  check(ML.emissiveNitsOf({ _hasEmissive: false, emissiveIntensity: 2500 }) === 0, 'no map → 0, whatever the strength says');
  check(ML.emissiveNitsOf({ _hasEmissive: true, emissiveIntensity: -5 }) === 0, 'a negative strength glows not at all');

  const lib = new ML([], '');
  lib.materials = [{ name: 'grass' }, { name: 'lava', _hasEmissive: true, emissiveIntensity: 800 }];
  lib.tiling = new Float32Array([16, 16]); lib.heightBlend = new Float32Array(2);
  lib.dispScale = new Float32Array(2); lib.hasHeight = new Uint8Array(2);
  const tex = lib._buildParamsTex(), d = tex.image.data, n = 2;
  check(tex.image.height === 3, 'paramsTex has a third row');
  check(d[(2*n + 0)*4 + 3] === 0 && d[(2*n + 1)*4 + 3] === 800, 'row 2.a = nits per material (0 for grass, 800 for lava)');
}

//--- 3. the shader reads what the library writes --------------------------------------
{
  const frag = fs.readFileSync(path.join(ROOT, 'src/glsl/terrain/terrain.frag'), 'utf8');
  check(/alandFieldFTexel\(FF_MATPARAMS, ivec2\(id, 2\)\)/.test(frag), 'terrain.frag reads row 2 (matParams3)');
  check(/u_heightArray[^;]*\)\.gba/.test(frag), 'terrain.frag samples emissive from the height array’s .gba');
  check(/if \(ep\.a > 0\.0\)/.test(frag), 'only materials with an emissive map pay for the taps');
  const iAdd = frag.indexOf('lit += emissive;'), iClamp = frag.indexOf('lit = max(lit, 0.0);');
  check(iAdd > 0 && iAdd < iClamp, 'emissive is added after the lighting, before the clamp and tone map');
}

console.log(fail ? `${fail} FAILED, ${pass} passed` : `all ${pass} checks passed`);
process.exit(fail ? 1 : 0);
