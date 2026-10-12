//heightmap-encode.js — one Float32 height grid → a heightmap file. The mirror of
//heightmap-decode.js, and written so every file it makes decodes back through it (see
//tests/test-terrain-import/check-encode.js), i.e. File → Export Heightmap… round-trips through
//File → Import Heightmap….
//
//  encode(format, grid, w, h, opts) → Uint8Array
//    grid  Float32Array of METRES, row 0 = top (−Z edge), same orientation the importer reads.
//    opts.blackM / opts.whiteM   metres mapped to 0 / full scale, for the normalized formats
//                                (png16, r16). Values outside clamp.
//    opts.waterM                 sl-raw only: the region water height byte (default 20).
//    opts.deflate(Uint8Array) → Uint8Array   zlib deflate (defaults to window.fflate.zlibSync)
//
//Formats (FORMATS below): png16 (16-bit grey), r16 (headerless uint16 little-endian — Unity /
//Unreal / World Machine), r32 (headerless float32 LE metres), tif32 (uncompressed float32
//TIFF, metres), exr32 (scanline uncompressed FLOAT 'Y', metres), sl-raw (Second Life / OpenSim
//13-channel .raw: height = ch0 · ch1 / 128, metres, ≥ 0).
(function(){
  var ALand = (typeof window !== 'undefined' && window.ALand) || (typeof global !== 'undefined' && global.ALand);
  ALand.core = ALand.core || {};

  var FORMATS = {
    'png16':  { label: 'PNG · 16-bit',             ext: 'png', metres: false },
    'r16':    { label: 'RAW · 16-bit (Unity, Unreal)', ext: 'r16', metres: false },
    'r32':    { label: 'RAW · 32-bit float',        ext: 'r32', metres: true },
    'tif32':  { label: 'TIFF · 32-bit float',       ext: 'tif', metres: true },
    'exr32':  { label: 'EXR · 32-bit float',        ext: 'exr', metres: true },
    'sl-raw': { label: 'Second Life / OpenSim RAW', ext: 'raw', metres: true }
  };

  function _deflater(opts){
    if(opts && opts.deflate) return opts.deflate;
    var ff = (typeof window !== 'undefined' && window.fflate) || (typeof global !== 'undefined' && global.fflate);
    if(ff && ff.zlibSync) return function(b){ return ff.zlibSync(b, { level: 6 }); };
    throw new Error('no deflate available (fflate not loaded)');
  }

  //0..65535 through black..white.
  function _u16(m, black, span){
    var v = Math.round((m - black) / span * 65535);
    return v < 0 ? 0 : v > 65535 ? 65535 : v;
  }

  //--- PNG (16-bit greyscale, Up filter) ---------------------------------------
  var _crcT = null;
  function _crc(u8, s, e){
    if(!_crcT){
      _crcT = new Int32Array(256);
      for(var n = 0; n < 256; n++){ var c = n; for(var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; _crcT[n] = c; }
    }
    var crc = -1;
    for(var i = s; i < e; i++) crc = _crcT[(crc ^ u8[i]) & 255] ^ (crc >>> 8);
    return (crc ^ -1) >>> 0;
  }
  function encodePng16(grid, w, h, black, span, opts){
    var stride = w * 2, raw = new Uint8Array((stride + 1) * h), prev = new Uint8Array(stride), cur = new Uint8Array(stride);
    for(var y = 0, rp = 0; y < h; y++){
      for(var x = 0; x < w; x++){ var v = _u16(grid[y * w + x], black, span); cur[x * 2] = v >> 8; cur[x * 2 + 1] = v & 255; }
      raw[rp++] = 2;                                  //Up: smooth terrain compresses far better
      for(var b = 0; b < stride; b++) raw[rp++] = (cur[b] - prev[b]) & 255;
      var t = prev; prev = cur; cur = t;
    }
    var z = _deflater(opts)(raw);
    var out = new Uint8Array(8 + 25 + 12 + z.length + 12), dv = new DataView(out.buffer), p = 0;
    out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0); p = 8;
    function chunk(type, len, fill){
      dv.setUint32(p, len); for(var i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
      fill(p + 8);
      dv.setUint32(p + 8 + len, _crc(out, p + 4, p + 8 + len)); p += 12 + len;
    }
    chunk('IHDR', 13, function(o){ dv.setUint32(o, w); dv.setUint32(o + 4, h); out[o + 8] = 16; out[o + 9] = 0; out[o + 10] = 0; out[o + 11] = 0; out[o + 12] = 0; });
    chunk('IDAT', z.length, function(o){ out.set(z, o); });
    chunk('IEND', 0, function(){});
    return out;
  }

  //--- headerless RAW ------------------------------------------------------------
  function encodeR16(grid, w, h, black, span){
    var out = new Uint8Array(w * h * 2), dv = new DataView(out.buffer);
    for(var i = 0; i < w * h; i++) dv.setUint16(i * 2, _u16(grid[i], black, span), true);
    return out;
  }
  function encodeR32(grid, w, h){
    var out = new Uint8Array(w * h * 4), dv = new DataView(out.buffer);
    for(var i = 0; i < w * h; i++) dv.setFloat32(i * 4, grid[i], true);
    return out;
  }

  //--- TIFF (little-endian, one uncompressed strip, float32) -----------------------
  function encodeTif32(grid, w, h){
    var tags = [                                      //[tag, type(3=SHORT,4=LONG), value] — ascending
      [256, 4, w], [257, 4, h], [258, 3, 32], [259, 3, 1], [262, 3, 1], [273, 4, 0],
      [277, 3, 1], [278, 4, h], [279, 4, w * h * 4], [284, 3, 1], [339, 3, 3]
    ];
    var ifd = 8, data = ifd + 2 + tags.length * 12 + 4;
    var out = new Uint8Array(data + w * h * 4), dv = new DataView(out.buffer);
    out[0] = 0x49; out[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, ifd, true);
    dv.setUint16(ifd, tags.length, true);
    tags.forEach(function(t, i){
      var o = ifd + 2 + i * 12, v = t[0] === 273 ? data : t[2];
      dv.setUint16(o, t[0], true); dv.setUint16(o + 2, t[1], true); dv.setUint32(o + 4, 1, true);
      if(t[1] === 3) dv.setUint16(o + 8, v, true); else dv.setUint32(o + 8, v, true);
    });
    dv.setUint32(ifd + 2 + tags.length * 12, 0, true);
    for(var i = 0; i < w * h; i++) dv.setFloat32(data + i * 4, grid[i], true);
    return out;
  }

  //--- OpenEXR (scanline, NO_COMPRESSION, one FLOAT channel 'Y') --------------------
  function encodeExr32(grid, w, h){
    var hdr = [], i;
    function bytes(arr){ for(var k = 0; k < arr.length; k++) hdr.push(arr[k]); }
    function str(s){ for(var k = 0; k < s.length; k++) hdr.push(s.charCodeAt(k)); hdr.push(0); }
    function i32(v){ hdr.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255); }
    function f32(v){ var b = new Uint8Array(new Float32Array([v]).buffer); bytes(b); }
    function attr(name, type, size, fill){ str(name); str(type); i32(size); fill(); }
    bytes([0x76, 0x2f, 0x31, 0x01, 2, 0, 0, 0]);
    attr('channels', 'chlist', 19, function(){ str('Y'); i32(2); bytes([0, 0, 0, 0]); i32(1); i32(1); hdr.push(0); });
    attr('compression', 'compression', 1, function(){ hdr.push(0); });
    attr('dataWindow', 'box2i', 16, function(){ i32(0); i32(0); i32(w - 1); i32(h - 1); });
    attr('displayWindow', 'box2i', 16, function(){ i32(0); i32(0); i32(w - 1); i32(h - 1); });
    attr('lineOrder', 'lineOrder', 1, function(){ hdr.push(0); });
    attr('pixelAspectRatio', 'float', 4, function(){ f32(1); });
    attr('screenWindowCenter', 'v2f', 8, function(){ f32(0); f32(0); });
    attr('screenWindowWidth', 'float', 4, function(){ f32(1); });
    hdr.push(0);
    var line = 8 + w * 4, table = hdr.length, first = table + h * 8;
    var out = new Uint8Array(first + h * line), dv = new DataView(out.buffer);
    out.set(hdr, 0);
    for(var y = 0; y < h; y++){
      var o = first + y * line;
      dv.setUint32(table + y * 8, o, true); dv.setUint32(table + y * 8 + 4, 0, true);
      dv.setInt32(o, y, true); dv.setInt32(o + 4, w * 4, true);
      for(i = 0; i < w; i++) dv.setFloat32(o + 8 + i * 4, grid[y * w + i], true);
    }
    return out;
  }

  //--- Second Life / OpenSim RAW ---------------------------------------------------
  //height = ch0 · ch1 / 128. Per texel, the multiplier that lands nearest (smaller multipliers
  //are finer: ch1 = 64 is 0.5 m steps up to 127.5 m); 255·255/128 ≈ 508 m is the ceiling.
  function encodeSlRaw(grid, w, h, opts){
    var out = new Uint8Array(w * h * 13), water = Math.max(0, Math.min(255, Math.round((opts && opts.waterM != null) ? opts.waterM : 20)));
    for(var i = 0; i < w * h; i++){
      var m = grid[i]; if(!(m > 0)) m = 0;
      var best0 = 0, best1 = 128, bestE = Infinity;
      var lo = Math.min(255, Math.max(1, Math.ceil(m * 128 / 255)));     //the finest step that still fits
      for(var c1 = lo; c1 <= Math.min(255, lo + 3); c1++){
        var c0 = Math.round(m * 128 / c1); if(c0 > 255) continue;
        var e = Math.abs(c0 * c1 / 128 - m);
        if(e < bestE){ bestE = e; best0 = c0; best1 = c1; if(e < 1e-4) break; }
      }
      out[i * 13] = best0; out[i * 13 + 1] = best1; out[i * 13 + 2] = water;
    }
    return out;
  }

  function encode(format, grid, w, h, opts){
    opts = opts || {};
    var black = +opts.blackM || 0, white = opts.whiteM != null ? +opts.whiteM : black + 1, span = (white - black) || 1;
    switch(format){
      case 'png16':  return encodePng16(grid, w, h, black, span, opts);
      case 'r16':    return encodeR16(grid, w, h, black, span);
      case 'r32':    return encodeR32(grid, w, h);
      case 'tif32':  return encodeTif32(grid, w, h);
      case 'exr32':  return encodeExr32(grid, w, h);
      case 'sl-raw': return encodeSlRaw(grid, w, h, opts);
    }
    throw new Error('unknown heightmap export format "' + format + '"');
  }

  ALand.core.heightmapEncode = { encode: encode, FORMATS: FORMATS };
})();
