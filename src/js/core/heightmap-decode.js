//heightmap-decode.js — imported heightmap files → one Float32 height grid.
//
//WHY THIS EXISTS, rather than an <img> + canvas: a browser decodes every image to 8-bit sRGB
//RGBA, so a 16-bit PNG or TIFF (what World Machine / Gaea / Houdini export) loses 8 of its 16
//bits on the way in — 256 levels over a mountain is a staircase — and a canvas round-trip can
//colour-manage or premultiply the values besides (see memory splat_cpu_premultiply). TIFF and
//EXR don't decode at all. So each format is parsed here from its bytes.
//
//  decode(bytes, name, opts) → { w, h, data: Float32Array (row 0 = top), metres: bool,
//                                format, bits }
//    metres:false → data is normalized 0..1 (black..white); the caller maps it through the
//                   import's Black/White metres.
//    metres:true  → float data that is already in metres (EXR / float TIFF / float RAW whose
//                   values leave 0..1); the caller uses it as-is.
//  opts.inflate(Uint8Array) → Uint8Array   zlib inflate (defaults to window.fflate.unzlibSync)
//
//Formats: raw/r16 (headerless; size + byte order are GUESSED — there is deliberately no UI for
//it), png (gray/RGB/RGBA/palette, 1-16 bit, non-interlaced), bmp (8/24/32-bit), tif/tiff
//(uncompressed/LZW/Deflate/PackBits, strips or tiles, 8/16/32-bit int or 32-bit float, both
//predictors), exr (scanline, NONE/ZIPS/ZIP, HALF/FLOAT/UINT). Multi-channel images read their
//first channel (Y/R/gray). Throws an Error with a user-readable message for anything else.
(function(){
  var ALand = (typeof window !== 'undefined' && window.ALand) || (typeof global !== 'undefined' && global.ALand);
  ALand.core = ALand.core || {};

  function _inflater(opts){
    if(opts && opts.inflate) return opts.inflate;
    var ff = (typeof window !== 'undefined' && window.fflate) || (typeof global !== 'undefined' && global.fflate);
    if(ff && ff.unzlibSync) return function(b){ return ff.unzlibSync(b); };
    throw new Error('no inflate available (fflate not loaded)');
  }

  function ext(name){ var m = /\.([^.]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }

  //Footprint in metres of a w-pixel edge at 1 px = 1 m. A 2^n+1 edge (1025, 4097 …) is the
  //vertex-count convention terrain tools export, spanning 2^n metres.
  function edgeMetres(n){ var m = n - 1; return (n > 2 && (m & (m - 1)) === 0) ? m : n; }

  //--- PNG --------------------------------------------------------------------
  function decodePng(u8, opts){
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var p = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0, idat = [], idatLen = 0, plte = null;
    while(p + 8 <= u8.length){
      var len = dv.getUint32(p), type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
      var body = u8.subarray(p + 8, p + 8 + len);
      if(type === 'IHDR'){
        w = dv.getUint32(p + 8); h = dv.getUint32(p + 12);
        depth = u8[p + 16]; ctype = u8[p + 17]; interlace = u8[p + 20];
      } else if(type === 'PLTE') plte = body;
      else if(type === 'IDAT'){ idat.push(body); idatLen += len; }
      else if(type === 'IEND') break;
      p += 12 + len;
    }
    if(!w || !h) throw new Error('not a valid PNG');
    if(interlace) throw new Error('interlaced PNGs are not supported — re-save without interlacing');
    var z = new Uint8Array(idatLen), o = 0;
    for(var i = 0; i < idat.length; i++){ z.set(idat[i], o); o += idat[i].length; }
    var raw = _inflater(opts)(z);
    var chans = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[ctype];
    if(!chans) throw new Error('unsupported PNG colour type ' + ctype);
    var bpp = Math.max(1, (chans * depth) >> 3);           //filter byte distance
    var stride = (w * chans * depth + 7) >> 3;
    var cur = new Uint8Array(stride), prev = new Uint8Array(stride);
    var out = new Float32Array(w * h), max = (1 << depth) - 1, rp = 0;
    for(var y = 0; y < h; y++){
      var f = raw[rp++];
      for(var x = 0; x < stride; x++){
        var a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0, v = raw[rp++];
        if(f === 1) v += a;
        else if(f === 2) v += b;
        else if(f === 3) v += (a + b) >> 1;
        else if(f === 4){ var pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
        cur[x] = v & 255;
      }
      var row = y * w;
      for(var px = 0; px < w; px++){
        var s;
        if(depth === 16) s = (cur[px * chans * 2] << 8) | cur[px * chans * 2 + 1];
        else if(depth === 8) s = cur[px * chans];
        else { var bit = px * depth; s = (cur[bit >> 3] >> (8 - depth - (bit & 7))) & max; }
        if(ctype === 3){
          if(!plte) throw new Error('palette PNG without a palette');
          out[row + px] = plte[s * 3] / 255;
        } else out[row + px] = s / max;
      }
      var t = prev; prev = cur; cur = t;
    }
    return { w: w, h: h, data: out, metres: false, format: 'png', bits: depth };
  }

  //--- BMP --------------------------------------------------------------------
  function decodeBmp(u8){
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if(u8[0] !== 0x42 || u8[1] !== 0x4d) throw new Error('not a valid BMP');
    var off = dv.getUint32(10, true), hdr = dv.getUint32(14, true);
    var w = dv.getInt32(18, true), hs = dv.getInt32(22, true), bits = dv.getUint16(28, true);
    var comp = hdr >= 40 ? dv.getUint32(30, true) : 0;
    if(comp !== 0 && comp !== 3) throw new Error('compressed BMPs are not supported');
    if(bits !== 8 && bits !== 24 && bits !== 32) throw new Error(bits + '-bit BMPs are not supported');
    var h = Math.abs(hs), bottomUp = hs > 0, stride = ((w * bits + 31) >> 5) << 2;
    var pal = (bits === 8) ? 14 + hdr : 0;
    var out = new Float32Array(w * h);
    for(var y = 0; y < h; y++){
      var src = off + (bottomUp ? h - 1 - y : y) * stride, row = y * w;
      for(var x = 0; x < w; x++){
        var v;
        if(bits === 8) v = u8[pal + u8[src + x] * 4 + 2];     //palette is B,G,R,0 — take R
        else v = u8[src + x * (bits >> 3) + 2];                //B,G,R(,A) — take R
        out[row + x] = v / 255;
      }
    }
    return { w: w, h: h, data: out, metres: false, format: 'bmp', bits: 8 };
  }

  //--- TIFF -------------------------------------------------------------------
  function lzwDecode(src, expect){
    var out = new Uint8Array(expect), op = 0;
    var dict = [], bitPos = 0, width = 9, prev = null;
    function reset(){ dict = []; for(var i = 0; i < 256; i++) dict.push([i]); dict.push(null, null); width = 9; }
    function read(){
      var byte = bitPos >> 3, sh = bitPos & 7;
      if(byte >= src.length) return 257;
      var v = ((src[byte] << 16) | ((src[byte + 1] || 0) << 8) | (src[byte + 2] || 0)) >> (24 - sh - width);
      bitPos += width;
      return v & ((1 << width) - 1);
    }
    reset();
    for(;;){
      var code = read();
      if(code === 257) break;
      if(code === 256){ reset(); prev = null; continue; }
      var entry;
      if(code < dict.length && dict[code]) entry = dict[code];
      else if(prev) entry = prev.concat([prev[0]]);
      else break;
      for(var i = 0; i < entry.length && op < expect; i++) out[op++] = entry[i];
      if(prev) dict.push(prev.concat([entry[0]]));
      prev = entry;
      //TIFF's LZW switches width one code EARLY ("early change").
      if(dict.length + 1 >= (1 << width) && width < 12) width++;
      if(op >= expect) break;
    }
    return out;
  }
  function packBitsDecode(src, expect){
    var out = new Uint8Array(expect), op = 0, i = 0;
    while(i < src.length && op < expect){
      var n = (src[i++] << 24) >> 24;
      if(n >= 0){ for(var k = 0; k <= n && op < expect; k++) out[op++] = src[i++]; }
      else if(n !== -128){ var v = src[i++]; for(var k2 = 0; k2 < 1 - n && op < expect; k2++) out[op++] = v; }
    }
    return out;
  }

  function decodeTiff(u8, opts){
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var le = u8[0] === 0x49;
    if(!(le || u8[0] === 0x4d) || dv.getUint16(2, le) !== 42) throw new Error('not a valid TIFF (BigTIFF is not supported)');
    var ifd = dv.getUint32(4, le), n = dv.getUint16(ifd, le), tags = {};
    var SZ = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
    for(var i = 0; i < n; i++){
      var e = ifd + 2 + i * 12, tag = dv.getUint16(e, le), type = dv.getUint16(e + 2, le), cnt = dv.getUint32(e + 4, le);
      var size = (SZ[type] || 1) * cnt, at = size <= 4 ? e + 8 : dv.getUint32(e + 8, le), vals = [];
      for(var k = 0; k < cnt && k < 1 << 20; k++){
        if(type === 3) vals.push(dv.getUint16(at + k * 2, le));
        else if(type === 4) vals.push(dv.getUint32(at + k * 4, le));
        else if(type === 16) vals.push(dv.getUint32(at + k * 8 + (le ? 0 : 4), le));   //LONG8 offsets
        else vals.push(u8[at + k]);
      }
      tags[tag] = vals;
    }
    function T(t, d){ return tags[t] ? tags[t][0] : d; }
    var w = T(256), h = T(257), bits = T(258, 1), comp = T(259, 1), spp = T(277, 1);
    var fmt = T(339, 1), pred = T(317, 1), planar = T(284, 1);
    if(!w || !h) throw new Error('TIFF has no image size');
    if(bits !== 8 && bits !== 16 && bits !== 32) throw new Error(bits + '-bit TIFFs are not supported');
    if(fmt === 3 && bits !== 32) throw new Error('only 32-bit float TIFFs are supported');
    var B = bits >> 3, chunkSpp = planar === 2 ? 1 : spp;
    var tiled = !!tags[322];
    var cw = tiled ? T(322) : w, ch = tiled ? T(323) : T(278, h);
    var offs = tiled ? tags[324] : tags[273], cnts = tiled ? tags[325] : tags[279];
    if(!offs) throw new Error('TIFF has no image data');
    var across = tiled ? Math.ceil(w / cw) : 1;
    var out = new Float32Array(w * h), max = fmt === 3 ? 1 : Math.pow(2, bits) - 1;
    var inflate = null;
    for(var c = 0; c < offs.length; c++){
      var cx0 = tiled ? (c % across) * cw : 0, cy0 = tiled ? Math.floor(c / across) * ch : c * ch;
      if(cy0 >= h) break;                                  //planar>1: only the first plane
      var rows = tiled ? ch : Math.min(ch, h - cy0), rowBytes = cw * chunkSpp * B, expect = rowBytes * rows;
      var src = u8.subarray(offs[c], offs[c] + (cnts ? cnts[c] : expect)), buf;
      if(comp === 1) buf = src;
      else if(comp === 5) buf = lzwDecode(src, expect);
      else if(comp === 8 || comp === 32946){ inflate = inflate || _inflater(opts); buf = inflate(src); }
      else if(comp === 32773) buf = packBitsDecode(src, expect);
      else throw new Error('TIFF compression ' + comp + ' is not supported');
      if(pred === 2 || pred === 3) buf = new Uint8Array(buf);   //copy — undoing the predictor writes in place
      var cdv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      for(var r = 0; r < rows; r++){
        var y = cy0 + r, rb = r * rowBytes;
        if(pred === 3){
          //Floating-point predictor: bytes were split into planes (MSB plane first) and then
          //horizontally differenced across the whole row.
          for(var q = 1; q < rowBytes; q++) buf[rb + q] = (buf[rb + q] + buf[rb + q - 1]) & 255;
          var tmp = buf.slice(rb, rb + rowBytes), per = cw * chunkSpp;
          for(var s = 0; s < per; s++) for(var bb = 0; bb < B; bb++) buf[rb + s * B + (le ? B - 1 - bb : bb)] = tmp[bb * per + s];
        } else if(pred === 2){
          for(var s2 = chunkSpp; s2 < cw * chunkSpp; s2++){
            var at2 = rb + s2 * B, pv = rb + (s2 - chunkSpp) * B;
            if(B === 1) buf[at2] = (buf[at2] + buf[pv]) & 255;
            else if(B === 2) cdv.setUint16(at2, cdv.getUint16(at2, le) + cdv.getUint16(pv, le), le);
            else cdv.setUint32(at2, cdv.getUint32(at2, le) + cdv.getUint32(pv, le), le);
          }
        }
        if(y >= h) continue;
        for(var x = 0; x < cw; x++){
          var X = cx0 + x; if(X >= w) break;
          var at3 = rb + x * chunkSpp * B, v;
          if(B === 1) v = buf[at3];
          else if(B === 2) v = fmt === 2 ? cdv.getInt16(at3, le) + 32768 : cdv.getUint16(at3, le);
          else if(fmt === 3) v = cdv.getFloat32(at3, le);
          else v = fmt === 2 ? cdv.getInt32(at3, le) + 2147483648 : cdv.getUint32(at3, le);
          out[y * w + X] = fmt === 3 ? v : v / max;
        }
      }
    }
    var res = { w: w, h: h, data: out, metres: false, format: 'tif', bits: bits };
    if(fmt === 3) res.metres = _floatLooksLikeMetres(out);
    return res;
  }

  //--- EXR --------------------------------------------------------------------
  function halfToFloat(hb){
    var s = (hb & 0x8000) ? -1 : 1, e = (hb >> 10) & 31, f = hb & 1023;
    if(e === 0) return s * f * 5.960464477539063e-8;
    if(e === 31) return f ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + f / 1024);
  }

  function decodeExr(u8, opts){
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if(dv.getUint32(0, true) !== 20000630) throw new Error('not a valid EXR');
    var flags = u8[5];
    if(flags & 0x02) throw new Error('tiled EXRs are not supported — export as scanlines');
    if(flags & 0x10) throw new Error('multi-part EXRs are not supported');
    var p = 8, chans = [], comp = 0, dw = null;
    function cstr(){ var s = ''; while(u8[p]) s += String.fromCharCode(u8[p++]); p++; return s; }
    for(;;){
      var name = cstr(); if(!name) break;
      var type = cstr(), size = dv.getInt32(p, true); p += 4;
      var end = p + size;
      if(name === 'channels'){
        while(u8[p]){ var cn = cstr(); chans.push({ name: cn, type: dv.getInt32(p, true) }); p += 16; }
      } else if(name === 'compression') comp = u8[p];
      else if(name === 'dataWindow') dw = [dv.getInt32(p, true), dv.getInt32(p + 4, true), dv.getInt32(p + 8, true), dv.getInt32(p + 12, true)];
      p = end;
    }
    if(!dw || !chans.length) throw new Error('EXR header is incomplete');
    var LPB = ({ 0: 1, 2: 1, 3: 16 })[comp];
    if(!LPB) throw new Error('EXR compression ' + (['NONE', 'RLE', 'ZIPS', 'ZIP', 'PIZ', 'PXR24', 'B44', 'B44A', 'DWAA', 'DWAB'][comp] || comp) +
                             ' is not supported — re-export with ZIP or no compression');
    var w = dw[2] - dw[0] + 1, h = dw[3] - dw[1] + 1;
    //Channels are stored alphabetically; pick the one that carries height.
    var pick = 0;
    ['Y', 'R', 'G', 'B'].some(function(n){ for(var i = 0; i < chans.length; i++) if(chans[i].name === n){ pick = i; return true; } return false; });
    var SZ = [4, 2, 4], chOff = 0;
    for(var c = 0; c < pick; c++) chOff += SZ[chans[c].type] * w;
    var lineBytes = 0; for(var c2 = 0; c2 < chans.length; c2++) lineBytes += SZ[chans[c2].type] * w;
    var pt = chans[pick].type, blocks = Math.ceil(h / LPB), tbl = p;
    var out = new Float32Array(w * h), inflate = comp ? _inflater(opts) : null;
    for(var bi = 0; bi < blocks; bi++){
      var at = Number(dv.getBigUint64 ? dv.getBigUint64(tbl + bi * 8, true) : dv.getUint32(tbl + bi * 8, true));
      var y0 = dv.getInt32(at, true) - dw[1], len = dv.getInt32(at + 4, true);
      var lines = Math.min(LPB, h - y0), raw = u8.subarray(at + 8, at + 8 + len), data;
      if(comp && len < lineBytes * lines){
        var z = inflate(raw);
        //ZIP predictor: deltas, then the two half-streams are interleaved.
        for(var k = 1; k < z.length; k++) z[k] = (z[k - 1] + z[k] - 128) & 255;
        data = new Uint8Array(z.length);
        var half = (z.length + 1) >> 1;
        for(var k2 = 0, a = 0, b = half; k2 < z.length; ){ data[k2++] = z[a++]; if(k2 < z.length) data[k2++] = z[b++]; }
      } else data = raw;
      var ddv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for(var l = 0; l < lines; l++){
        var base = l * lineBytes + chOff, row = (y0 + l) * w;
        for(var x = 0; x < w; x++){
          out[row + x] = pt === 1 ? halfToFloat(ddv.getUint16(base + x * 2, true))
                       : pt === 2 ? ddv.getFloat32(base + x * 4, true)
                       : ddv.getUint32(base + x * 4, true);
        }
      }
    }
    return { w: w, h: h, data: out, metres: _floatLooksLikeMetres(out), format: 'exr', bits: pt === 1 ? 16 : 32 };
  }

  //A float file holding 0..1 is normalized (the convention every export dialog offers);
  //anything outside that range can only be real units.
  function _floatLooksLikeMetres(d){
    for(var i = 0; i < d.length; i++){ var v = d[i]; if(v < -1e-4 || v > 1.0001) return true; }
    return false;
  }

  //--- RAW / R16 (headerless) -------------------------------------------------
  //Size: the largest square that the byte count fits exactly, preferring 16-bit (the format's
  //reason to exist), then 32-bit float, then 8-bit. Byte order: whichever reading is SMOOTHER
  //(a heightfield's neighbours are close; the wrong order turns every low byte into noise).
  function decodeRaw(u8, name){
    var n = u8.length, e = ext(name);
    function sq(count){ var s = Math.round(Math.sqrt(count)); return (s * s === count) ? s : 0; }
    var order = e === 'r32' ? [4, 2, 1] : e === 'r8' ? [1, 2, 4] : [2, 4, 1];
    for(var oi = 0; oi < order.length; oi++){
      var B = order[oi]; if(n % B) continue;
      var s = sq(n / B); if(!s) continue;
      var dv = new DataView(u8.buffer, u8.byteOffset, n), out = new Float32Array(s * s);
      if(B === 1){ for(var i = 0; i < out.length; i++) out[i] = u8[i] / 255; return { w: s, h: s, data: out, metres: false, format: 'raw', bits: 8 }; }
      var le = _rawLittleEndian(dv, s, B);
      if(B === 2){ for(var j = 0; j < out.length; j++) out[j] = dv.getUint16(j * 2, le) / 65535; return { w: s, h: s, data: out, metres: false, format: 'raw', bits: 16 }; }
      for(var k = 0; k < out.length; k++) out[k] = dv.getFloat32(k * 4, le);
      if(!_finiteMostly(out)) continue;                     //not float data after all
      return { w: s, h: s, data: out, metres: _floatLooksLikeMetres(out), format: 'raw', bits: 32 };
    }
    var sl = n % 13 ? null : _slRawShape(u8, n / 13, sq(n / 13));
    if(sl) return decodeSecondLifeRaw(u8, sl.w, sl.h);
    throw new Error('can\'t work out this RAW file\'s size (' + n + ' bytes isn\'t a square 8/16/32-bit grid or a Second Life 13-channel RAW)');
  }
  //Second Life / OpenSim terrain RAW: 13 interleaved 8-bit channels per pixel (256² for a
  //region; OpenSim var-regions are any multiple of 256 a side, and need not be square).
  //ch0 × ch1 / 128 = height in METRES (ch1 is a per-pixel multiplier), ch2 = water height in
  //metres; the rest is parcel/legacy data. Row 0 is the region's NORTH edge (OpenSim's LLRAW
  //loader flips it into its y-up array), i.e. map-top.
  //Never ambiguous with the plain layouts: 13·s² can't be t², 2t² or 4t².
  function _slHeight(u8, i){ return u8[i * 13] * u8[i * 13 + 1] / 128; }
  //Shape: an exact square wins outright unless a rectangle of 256-multiples also fits — then
  //(no header to ask) the width whose rows line up SMOOTHEST; a wrong width shears every row.
  function _slRawShape(u8, px, s){
    var cands = [];
    for(var w = 256; w <= px / 256; w += 256) if(px % w === 0 && (px / w) % 256 === 0) cands.push(w);
    if(!cands.length) return s ? { w: s, h: s } : null;
    if(cands.length === 1) return { w: cands[0], h: px / cands[0] };
    var best = null, bestR = Infinity;
    for(var c = 0; c < cands.length; c++){
      var W = cands[c], H = px / W, sum = 0, cnt = 0, step = Math.max(1, Math.floor(H / 64));
      for(var y = 1; y < H; y += step) for(var x = 0; x < W; x++){
        sum += Math.abs(_slHeight(u8, y * W + x) - _slHeight(u8, (y - 1) * W + x)); cnt++;
      }
      var r = sum / cnt;
      if(r < bestR - 1e-9 || (Math.abs(r - bestR) <= 1e-9 && W === s)){ bestR = r; best = { w: W, h: H }; }
    }
    return best;
  }
  function decodeSecondLifeRaw(u8, w, h){
    var out = new Float32Array(w * h);
    for(var i = 0; i < out.length; i++) out[i] = _slHeight(u8, i);
    return { w: w, h: h, data: out, metres: true, format: 'sl-raw', bits: 8, waterM: u8[2] };
  }
  function _rawLittleEndian(dv, s, B){
    function rough(le){
      var sum = 0, step = Math.max(1, Math.floor(s / 64));
      for(var y = 0; y < s; y += step){
        var prev = null;
        for(var x = 0; x < s; x++){
          var at = (y * s + x) * B;
          var v = B === 2 ? dv.getUint16(at, le) / 65535 : dv.getFloat32(at, le);
          if(!isFinite(v)) return Infinity;
          if(prev !== null) sum += Math.abs(v - prev);
          prev = v;
        }
      }
      return sum;
    }
    return rough(true) <= rough(false);
  }
  function _finiteMostly(d){
    var bad = 0, step = Math.max(1, Math.floor(d.length / 4096)), seen = 0;
    for(var i = 0; i < d.length; i += step){ seen++; if(!isFinite(d[i]) || Math.abs(d[i]) > 1e6) bad++; }
    return bad <= seen * 0.01;
  }

  function decode(bytes, name, opts){
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if(u8.length < 8) throw new Error('file is empty');
    var r;
    if(u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) r = decodePng(u8, opts);
    else if(u8[0] === 0x42 && u8[1] === 0x4d && /^(bmp|dib)$/.test(ext(name) || 'bmp')) r = decodeBmp(u8);
    else if((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 42) || (u8[0] === 0x4d && u8[1] === 0x4d && u8[3] === 42)) r = decodeTiff(u8, opts);
    else if(u8[0] === 0x76 && u8[1] === 0x2f && u8[2] === 0x31 && u8[3] === 0x01) r = decodeExr(u8, opts);
    else if(/^(raw|r16|r32|r8|bin)$/.test(ext(name))) r = decodeRaw(u8, name);
    else throw new Error('unrecognised file type — use raw, r16, png, bmp, tif or exr');
    if(!(r.w > 0 && r.h > 0)) throw new Error('image has no pixels');
    for(var i = 0; i < r.data.length; i++) if(!isFinite(r.data[i])) r.data[i] = 0;
    return r;
  }

  ALand.core.heightmapDecode = {
    decode: decode,
    edgeMetres: edgeMetres,
    ACCEPT: '.raw,.r16,.r32,.png,.bmp,.tif,.tiff,.exr',
    _halfToFloat: halfToFloat
  };
})();
