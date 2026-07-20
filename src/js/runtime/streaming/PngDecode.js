//streaming/PngDecode — the one PNG→RGBA decoder the runtime's data tiles share.
//
//WHY THIS IS NOT A CANVAS CALL. Every data tile a-land exports carries payload in the
//ALPHA channel — water level.A is depth, navmesh A is zone|flags, light A is sky
//visibility — and a drawImage/getImageData round-trip premultiplies (RGB×A/255 and back),
//which destroys RGB irrecoverably wherever A < 255. So data tiles are decoded by hand,
//and this is the hand. Its exact counterpart is the byte-exact writer in editor/save.js
//(_encodePngRGBA): 8-bit RGBA, colorType 6, non-interlaced. All five scanline filters are
//accepted even though the writer only emits filter 0, because a tile re-encoded by any
//other tool should still load.
//
//It lived in WaterReader until three consumers wanted it (NavmeshRuntime already reached
//across for WaterReader.decodePngRGBA, and LightReader made three) — a decoder that every
//tile stack needs does not belong to the water one. WaterReader still re-exports it, so
//nothing that already calls it through there has to change.
//
//Inflation uses DecompressionStream (browsers + Node ≥18). Pure and Promise-returning:
//bytes in, {w, h, data:Uint8Array RGBA} out.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

(function(){

  function decodePngRGBA(bytes){
    try {
      var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      var p = 8, w = 0, h = 0, idat = [], idatLen = 0;
      while(p + 8 <= bytes.length){
        var len = dv.getUint32(p);
        var type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
        var dataOff = p + 8;
        if(type === 'IHDR'){
          w = dv.getUint32(dataOff); h = dv.getUint32(dataOff + 4);
          var bitDepth = bytes[dataOff + 8], colorType = bytes[dataOff + 9], interlace = bytes[dataOff + 12];
          if(bitDepth !== 8 || colorType !== 6 || interlace !== 0)
            return Promise.reject(new Error('PngDecode: unsupported PNG layout (want 8-bit RGBA non-interlaced)'));
        } else if(type === 'IDAT'){
          idat.push(bytes.subarray(dataOff, dataOff + len)); idatLen += len;
        } else if(type === 'IEND'){ break; }
        p = dataOff + len + 4;
      }
      if(!w || !h || !idatLen) return Promise.reject(new Error('PngDecode: malformed PNG'));
      var z = new Uint8Array(idatLen), zo = 0;
      for(var i = 0; i < idat.length; i++){ z.set(idat[i], zo); zo += idat[i].length; }
      if(typeof DecompressionStream === 'undefined')
        return Promise.reject(new Error('PngDecode: DecompressionStream unavailable'));
      var ds = new DecompressionStream('deflate');
      var stream = new Blob([z]).stream().pipeThrough(ds);
      return new Response(stream).arrayBuffer().then(function(buf){
        var raw = new Uint8Array(buf);
        var stride = w * 4, out = new Uint8Array(w * h * 4);
        for(var y = 0; y < h; y++){
          var ro = y * (stride + 1), oo = y * stride, filter = raw[ro], x;
          var po = oo - stride;                       //previous (up) scanline in out
          switch(filter){
            case 0:
              out.set(raw.subarray(ro + 1, ro + 1 + stride), oo);
              break;
            case 1: //Sub
              for(x = 0; x < stride; x++)
                out[oo + x] = (raw[ro + 1 + x] + (x >= 4 ? out[oo + x - 4] : 0)) & 255;
              break;
            case 2: //Up
              for(x = 0; x < stride; x++)
                out[oo + x] = (raw[ro + 1 + x] + (y > 0 ? out[po + x] : 0)) & 255;
              break;
            case 3: //Average
              for(x = 0; x < stride; x++){
                var a3 = x >= 4 ? out[oo + x - 4] : 0, b3 = y > 0 ? out[po + x] : 0;
                out[oo + x] = (raw[ro + 1 + x] + ((a3 + b3) >> 1)) & 255;
              }
              break;
            case 4: //Paeth
              for(x = 0; x < stride; x++){
                var a4 = x >= 4 ? out[oo + x - 4] : 0, b4 = y > 0 ? out[po + x] : 0,
                    c4 = (x >= 4 && y > 0) ? out[po + x - 4] : 0;
                var pp = a4 + b4 - c4, pa = Math.abs(pp - a4), pb = Math.abs(pp - b4), pc = Math.abs(pp - c4);
                out[oo + x] = (raw[ro + 1 + x] + ((pa <= pb && pa <= pc) ? a4 : (pb <= pc ? b4 : c4))) & 255;
              }
              break;
            default:
              throw new Error('PngDecode: bad PNG filter ' + filter);
          }
        }
        return { w: w, h: h, data: out };
      });
    } catch(e){ return Promise.reject(e); }
  }

  ALand.runtime.streaming.decodePngRGBA = decodePngRGBA;
  if(typeof module !== 'undefined' && module.exports) module.exports = decodePngRGBA;
})();
