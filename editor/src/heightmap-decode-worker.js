//heightmap-decode-worker.js — runs core/heightmap-decode off the main thread.
//A 4097² LZW TIFF takes over a second to inflate + unpack; Import terrain decodes on Add, so the
//editor would hitch once per file without this.
//  main → worker : { id, name, bytes: ArrayBuffer }         (bytes transferred)
//  worker → main : { id, ok: true, w, h, data, metres, format, bits }  (data transferred)
//                | { id, ok: false, error }
self.window = self;
self.ALand = { core: {}, runtime: {} };
importScripts('/src/js/vendor/fflate.js');
importScripts('/src/js/core/heightmap-decode.js');

self.onmessage = function(e){
  var d = e.data;
  try {
    var r = ALand.core.heightmapDecode.decode(new Uint8Array(d.bytes), d.name);
    self.postMessage({ id: d.id, ok: true, w: r.w, h: r.h, data: r.data, metres: r.metres,
                       format: r.format, bits: r.bits }, [r.data.buffer]);
  } catch(err){
    self.postMessage({ id: d.id, ok: false, error: (err && err.message) || String(err) });
  }
};
