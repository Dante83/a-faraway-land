//Decode a heightmap PNG URL into a single-channel float array + THREE.DataTexture.
//
//Encoding (Phase D+): heights are RGB-packed 24-bit. The bake writes a normalised
//height h in [0,1] as a 24-bit integer V = round(h * 16777215) split big-endian
//across R(hi) G(mid) B(lo); alpha is unused (the canvas premultiply/unpremultiply
//round-trip corrupts non-colour data stored in alpha, so we never pack into it).
//
//We decode that back to a real float on the CPU and upload an R32F (FloatType)
//texture, rather than uploading the packed bytes and decoding in the shader. The
//reason is filtering: a packed-byte texture can only be NearestFiltered — hardware
//linear interpolation blends R/G/B independently and produces garbage at texel
//boundaries. A float texture linear-filters correctly, which the per-vertex height
//sampling and per-fragment macro-normal gradient both depend on. Net: zero shader
//changes (it still reads `.r`), full precision, correct filtering.
//
//Back-compat: a legacy 8-bit grayscale tile has R=G=B=h8, which decodes to
//h8*(65536+256+1)/16777215 = h8/255 exactly — i.e. identical to the old
//normalised-byte value. So existing tiles render unchanged until they are
//re-baked with real 24-bit packing.
//
//NOTE (Phase E editor): `data` is now Float32 in [0,1] (was Uint8 0..255). The
//editor height-brush, raycast height lookup, and exportHeightTilePng all assume
//the old 0..255 single-channel representation and must be updated to read/write
//floats + re-encode the 24-bit RGB pack on export when that work resumes.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

//R32F linear filtering needs OES_texture_float_linear in WebGL2. Enabled once
//from land-terrain.js against the live renderer; without it a float texture
//sampled with LinearFilter reads back as (0,0,0,1) and the terrain goes flat.
ALand.runtime.streaming.HEIGHT_INV_24BIT = 1 / 16777215;

ALand.runtime.streaming.decodeHeightmapPng = function(url){
  return new Promise(function(resolve, reject){
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = function(){ reject(new Error('a-land: failed to load ' + url)); };
    img.onload = function(){
      var canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      //willReadFrequently keeps the canvas on the CPU. A default (GPU-backed) canvas makes
      //getImageData a readback that waits on the GPU process's whole queue — measured at
      //up to 0.55 s per tile in the editor while flying, once per streamed height tile.
      var ctx = canvas.getContext('2d', {willReadFrequently: true});
      ctx.drawImage(img, 0, 0);
      var imageData = ctx.getImageData(0, 0, img.width, img.height);
      var px = imageData.data;
      var n = img.width * img.height;
      var inv = ALand.runtime.streaming.HEIGHT_INV_24BIT;
      var heights = new Float32Array(n);
      for(var i = 0; i < n; i++){
        var o = i * 4;
        //Big-endian 24-bit: R is the high byte, B the low byte.
        heights[i] = (px[o] * 65536 + px[o + 1] * 256 + px[o + 2]) * inv;
      }
      var tex = new THREE.DataTexture(
        heights, img.width, img.height,
        THREE.RedFormat, THREE.FloatType
      );
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      resolve({texture: tex, width: img.width, height: img.height, data: heights});
    };
    img.src = url;
  });
};
