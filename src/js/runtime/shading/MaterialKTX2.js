//A compiled world's terrain textures, from KTX2 (Basis Universal UASTC) to GPU-compressed
//THREE.CompressedArrayTextures: BC7 on desktop, ASTC 4x4 where there is no BC7, ETC2 where there
//is neither, and plain RGBA8 when the device can take no compressed format at all (which costs
//what the PNG path costs, so it is a fallback, never a failure).
//
//Compile Land bakes ONE file per map type (editor/scripts/bake-ktx2.mjs: albedo, normal, ORM),
//each a 2D array with one layer per material and its mips baked in. MaterialLibrary's precompiled
//mode (see _loadPrecompiled) hands those URLs here and binds the results where the
//DataArrayTextures were; terrain.frag's sampler2DArray declarations do not change.
//
//WHY NOT three's KTX2Loader. It is an ES module in three's examples, which A-Frame's bundled THREE
//does not carry, and it is a general loader (cubemaps, HDR, ETC1S...) for a job that is one shape
//here: a UASTC 2D array. This file talks to the same transcoder three ships
//(vendor/basis_transcoder.js + .wasm, unmodified) and uses the same calls its worker makes.
//
//Transcoding runs in Web Workers built from a Blob, one per file, so the three arrays transcode in
//parallel and the page never stalls on 30 layers x 2048² of BC7 encoding work. The transcoder is
//found relative to THIS script, the way ObjectPhysics finds Rapier: /src/js/vendor/ in the
//editor, lib/vendor/ in a compiled world, vendor/ beside a single-file bundle.

ALand.runtime = ALand.runtime || {};

ALand.runtime.MaterialKTX2 = (function(){
  var VENDOR_DIR = (function(){
    try {
      var s = typeof document !== 'undefined' && document.currentScript && document.currentScript.src;
      if(s && /runtime\/shading\/MaterialKTX2\.js(\?.*)?$/.test(s)) return s.replace(/runtime\/shading\/MaterialKTX2\.js(\?.*)?$/, 'vendor/');
      if(s) return new URL('vendor/', s).href;
    } catch(e){}
    return null;
  })();

  //Transcoder target formats (basisu transcoder_texture_format) and what they cost per texel.
  //`three` is read lazily: THREE may not exist when this file is parsed (tests, workers).
  var FORMATS = [
    { name: 'BC7',       ext: 'EXT_texture_compression_bptc',   basis: 6,  three: 'RGBA_BPTC_Format',     bytes: 1 },
    { name: 'ASTC 4x4',  ext: 'WEBGL_compressed_texture_astc',  basis: 10, three: 'RGBA_ASTC_4x4_Format', bytes: 1 },
    //ETC1 data IS valid ETC2 RGB (nothing here reads alpha): half the bytes of ETC2 RGBA.
    { name: 'ETC2 RGB',  ext: 'WEBGL_compressed_texture_etc',   basis: 0,  three: 'RGB_ETC2_Format',      bytes: 0.5 },
    { name: 'RGBA8',     ext: null,                             basis: 13, three: 'RGBAFormat',           bytes: 4 }
  ];

  //The first format the renderer can sample. `force` (a FORMATS name) is for tests and for
  //comparing codecs on one machine: ALand.runtime.MaterialKTX2.FORCE_FORMAT = 'RGBA8'.
  function pickFormat(renderer, force){
    force = force || api.FORCE_FORMAT;
    //No renderer handed in: ask a throwaway WebGL2 context which extensions this GPU has. (The
    //renderer that will sample the texture enables the extension itself when it uploads it.)
    var probeExts = null;
    if(!renderer && typeof document !== 'undefined'){
      try {
        var pgl = document.createElement('canvas').getContext('webgl2');
        probeExts = (pgl && pgl.getSupportedExtensions()) || [];
        var lose = pgl && pgl.getExtension('WEBGL_lose_context');
        if(lose) lose.loseContext();
      } catch(e){ probeExts = []; }
    }
    var has = function(ext){
      if(!ext) return true;
      try {
        if(probeExts) return probeExts.indexOf(ext) >= 0;
        if(renderer && renderer.extensions && renderer.extensions.has) return renderer.extensions.has(ext);
        var gl = renderer && renderer.getContext ? renderer.getContext() : null;
        return !!(gl && gl.getExtension(ext));
      } catch(e){ return false; }
    };
    for(var i = 0; i < FORMATS.length; i++){
      var f = FORMATS[i];
      if(force && f.name !== force) continue;
      if(has(f.ext)) return f;
    }
    return FORMATS[FORMATS.length - 1];
  }

  //The worker. Classic script, so importScripts can pull in the Emscripten wrapper; BASIS gets
  //the wasm bytes the page already fetched (one download however many workers there are).
  var WORKER_SRC = [
    'var M = null, ready = null;',
    'onmessage = function(e){',
    '  var m = e.data;',
    "  if(m.type === 'init'){",
    '    importScripts(m.js);',
    '    ready = BASIS({ wasmBinary: m.wasm }).then(function(mod){ mod.initializeBasis(); M = mod; });',
    '    return;',
    '  }',
    '  ready.then(function(){ return fetch(m.url, { credentials: "same-origin" }); }).then(function(r){',
    "    if(!r.ok) throw new Error('HTTP ' + r.status + ' for ' + m.url);",
    '    return r.arrayBuffer();',
    '  }).then(function(buf){',
    '    var f = new M.KTX2File(new Uint8Array(buf));',
    '    buf = null;',
    '    try {',
    "      if(!f.isValid()) throw new Error('not a valid KTX2 file');",
    "      if(!f.isUASTC() && !f.isETC1S()) throw new Error('not Basis Universal data');",
    '      var W = f.getWidth(), H = f.getHeight(), L = f.getLayers() || 1, N = f.getLevels();',
    "      if(!f.startTranscoding()) throw new Error('startTranscoding failed');",
    '      var mips = [], bufs = [];',
    '      for(var lv = 0; lv < N; lv++){',
    '        var parts = [], total = 0, mw = 0, mh = 0;',
    '        for(var k = 0; k < L; k++){',
    '          var info = f.getImageLevelInfo(lv, k, 0);',
    '          mw = N > 1 ? info.origWidth : info.width; mh = N > 1 ? info.origHeight : info.height;',
    '          var dst = new Uint8Array(f.getImageTranscodedSizeInBytes(lv, k, 0, m.format));',
    "          if(!f.transcodeImage(dst, lv, k, 0, m.format, 0, -1, -1)) throw new Error('transcodeImage failed at level ' + lv + ' layer ' + k);",
    '          parts.push(dst); total += dst.length;',
    '        }',
    '        var out = new Uint8Array(total), off = 0;',
    '        for(var p = 0; p < parts.length; p++){ out.set(parts[p], off); off += parts[p].length; }',
    '        mips.push({ data: out, width: mw, height: mh }); bufs.push(out.buffer);',
    '      }',
    '      postMessage({ id: m.id, ok: true, width: W, height: H, layers: L, levels: N,',
    '                    transfer: f.getDFDTransferFunc(), mips: mips }, bufs);',
    '    } finally { f.close(); f.delete(); }',
    '  })["catch"](function(err){ postMessage({ id: m.id, ok: false, error: String(err && err.message || err) }); });',
    '};'
  ].join('\n');

  var wasmPromise = null, nextId = 1;

  function transcoderUrls(){
    var dir = api.TRANSCODER_DIR || VENDOR_DIR;
    if(!dir) return null;
    return { js: new URL('basis_transcoder.js', dir).href, wasm: new URL('basis_transcoder.wasm', dir).href };
  }

  function wasm(){
    if(!wasmPromise){
      var u = transcoderUrls();
      if(!u) return Promise.reject(new Error('cannot locate vendor/basis_transcoder.* (no script URL)'));
      wasmPromise = fetch(u.wasm).then(function(r){
        if(!r.ok) throw new Error('HTTP ' + r.status + ' for ' + u.wasm);
        return r.arrayBuffer();
      });
      wasmPromise['catch'](function(){ wasmPromise = null; });
    }
    return wasmPromise;
  }

  //Transcode one file in its own worker, which ends with it (they hold a wasm heap the size of the
  //file; nothing is gained by keeping one around after the world has loaded).
  function transcode(url, fmt){
    return wasm().then(function(bin){
      return new Promise(function(resolve, reject){
        var blob = new Blob([WORKER_SRC], { type: 'text/javascript' });
        var bu = URL.createObjectURL(blob);
        var w;
        try { w = new Worker(bu); } catch(e){ URL.revokeObjectURL(bu); reject(e); return; }
        var id = nextId++;
        var done = function(){ try { w.terminate(); } catch(e){} URL.revokeObjectURL(bu); };
        w.onmessage = function(e){
          var d = e.data;
          if(!d || d.id !== id) return;
          done();
          if(d.ok) resolve(d); else reject(new Error(d.error));
        };
        w.onerror = function(e){ done(); reject(new Error('transcoder worker: ' + (e && e.message || 'failed'))); };
        w.postMessage({ type: 'init', js: transcoderUrls().js, wasm: bin.slice(0) });
        w.postMessage({ type: 'transcode', id: id, url: new URL(url, location.href).href, format: fmt.basis });
      });
    });
  }

  //A transcoded file → the texture the terrain binds. Same sampling as MaterialLibrary._makeArrayTex:
  //trilinear, anisotropic, repeat. The mips come from the file (generateMipmaps cannot run on
  //compressed data, and the baked ones are better filtered than a box anyway).
  function makeTexture(d, fmt, srgb){
    var mips = d.mips;
    var tex;
    var gen = false;
    if(fmt.three === 'RGBAFormat'){
      //No compressed format: level 0 of the RGBA32 transcode, and the GPU builds the mips, exactly
      //as the PNG path does (three uploads only level 0 of a DataArrayTexture).
      tex = new THREE.DataArrayTexture(mips[0].data, d.width, d.height, d.layers);
      tex.format = THREE.RGBAFormat;
      gen = true;
    } else {
      tex = new THREE.CompressedArrayTexture(mips, d.width, d.height, d.layers, THREE[fmt.three], THREE.UnsignedByteType);
    }
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = (gen || d.levels > 1) ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    var ML = ALand.runtime.MaterialLibrary;
    tex.anisotropy = (ML && ML._maxAnisotropy) || 16;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = gen;
    tex.flipY = false;
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  //Load one baked array. opts: { srgb, layers, width, height } — what map.json promised; a file
  //that disagrees is refused (the caller falls back to PNGs) rather than drawn wrong.
  function loadArray(url, renderer, opts){
    opts = opts || {};
    var fmt = pickFormat(renderer);
    return transcode(url, fmt).then(function(d){
      if(opts.layers != null && d.layers !== opts.layers) throw new Error(url + ': ' + d.layers + ' layers, map.json says ' + opts.layers);
      if(opts.width != null && (d.width !== opts.width || d.height !== opts.height)){
        throw new Error(url + ': ' + d.width + 'x' + d.height + ', map.json says ' + opts.width + 'x' + opts.height);
      }
      //KHR_DF_TRANSFER_SRGB = 2. A file whose transfer function disagrees with the map type would
      //light the terrain wrong (an sRGB-decoded normal map, a linear albedo) — refuse it.
      if(opts.srgb != null && (d.transfer === 2) !== !!opts.srgb){
        throw new Error(url + ': transfer function ' + d.transfer + ', expected ' + (opts.srgb ? 'sRGB' : 'linear'));
      }
      return { texture: makeTexture(d, fmt, !!opts.srgb), width: d.width, height: d.height, layers: d.layers, format: fmt };
    });
  }

  var api = {
    FORMATS: FORMATS,
    FORCE_FORMAT: null,
    TRANSCODER_DIR: null,     //override (a URL ending in /) when the vendor folder lives elsewhere
    pickFormat: pickFormat,
    loadArray: loadArray,
    _vendorDir: VENDOR_DIR
  };
  return api;
})();
