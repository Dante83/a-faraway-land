//AssetCrypto — decrypts a build's encrypted object files in memory.
//
//Compile Land's "Encrypt object files" (Project Properties) stores every model and object texture
//a build ships as AES-256-GCM; objects.json carries one key per asset (`crypto.keys`). The format,
//the reasons for it, and what it does NOT protect against are written down once, in
//editor/scripts/asset-crypto.mjs. In short:
//
//   'ALEN' | version 1 | flags (bit 0 = gzip) | 0 0 | IV (12) | ciphertext + tag (16)
//   AAD = the 8 header bytes. Decrypt, then gunzip when the flag says so.
//
//A file WITHOUT the magic is handed back untouched, so a build that encrypted some files and not
//others (an older build, an interrupted pass) still loads whatever it has.
//
//OFF THE MAIN THREAD. AES-GCM in WebCrypto already runs off it, but DecompressionStream does not:
//gunzipping an 85 MB model held the main thread ~120-160 ms (measured, Chromium and Firefox), a
//visible hitch while the world streams. So both steps run in one small worker, built from the
//source below (no extra file to ship), with the buffers TRANSFERRED both ways. A page whose CSP
//refuses blob: workers falls back to doing the same on the main thread.
//
//NEEDS A SECURE CONTEXT. crypto.subtle exists only on https:// or localhost. Opened from file:// or
//plain http, an encrypted file cannot be read, and this says so once instead of letting every
//model fail with a different error. DecompressionStream (Chrome 80, Firefox 113, Safari 16.4)
//handles the gzip.
//
//Classic ES5 like the rest of the runtime, so it ships unbundled in lib/.
(function(){
  var ALand = window.ALand = window.ALand || {};
  ALand.runtime = ALand.runtime || {};

  var HEADER = 8, IV = 12, TAG = 16, FLAG_GZIP = 1;
  var keyCache = {};      //base64 → Promise<CryptoKey>
  var warned = false;

  function subtle(){
    var c = (typeof crypto !== 'undefined') ? crypto : (typeof window !== 'undefined' ? window.crypto : null);
    return (c && c.subtle) || null;
  }

  function isEncrypted(buf){
    var u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    return u.length >= HEADER + IV + TAG && u[0] === 0x41 && u[1] === 0x4c && u[2] === 0x45 && u[3] === 0x4e;  //'ALEN'
  }

  function fromB64(s){
    var bin = atob(String(s)), out = new Uint8Array(bin.length);
    for(var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function keyFor(b64){
    if(keyCache[b64]) return keyCache[b64];
    var s = subtle();
    var p = s.importKey('raw', fromB64(b64), {name: 'AES-GCM'}, false, ['decrypt']);
    keyCache[b64] = p;
    p.then(null, function(){ delete keyCache[b64]; });   //a bad key must not poison later attempts
    return p;
  }

  function gunzip(bytes){
    if(typeof DecompressionStream === 'undefined'){
      return Promise.reject(new Error('this browser cannot decompress (no DecompressionStream)'));
    }
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }

  //The decrypt itself, on whichever thread runs it: (Uint8Array of the whole file, CryptoKey promise
  //source) → Promise<ArrayBuffer>. The worker below runs the same steps from its own copy.
  function decryptHere(u, keyB64){
    var header = u.subarray(0, HEADER), flags = u[5];
    var iv = u.subarray(HEADER, HEADER + IV), body = u.subarray(HEADER + IV);
    return keyFor(keyB64).then(function(key){
      return subtle().decrypt({name: 'AES-GCM', iv: iv, additionalData: header, tagLength: TAG * 8}, key, body);
    }).then(function(plain){
      return (flags & FLAG_GZIP) ? gunzip(plain) : plain;
    });
  }

  var WORKER_SRC = [
    'var keys = {};',
    'postMessage({ready: true});',
    'function b64(s){ var b = atob(s), o = new Uint8Array(b.length); for(var i = 0; i < b.length; i++) o[i] = b.charCodeAt(i); return o; }',
    'onmessage = function(e){',
    '  var d = e.data, u = new Uint8Array(d.buf);',
    '  var kp = keys[d.key] || (keys[d.key] = crypto.subtle.importKey("raw", b64(d.key), {name: "AES-GCM"}, false, ["decrypt"]));',
    '  kp.then(function(k){',
    '    return crypto.subtle.decrypt({name: "AES-GCM", iv: u.subarray(' + HEADER + ', ' + (HEADER + IV) + '), additionalData: u.subarray(0, ' + HEADER + '), tagLength: ' + (TAG * 8) + '}, k, u.subarray(' + (HEADER + IV) + '));',
    '  }).then(function(p){',
    '    if(!(u[5] & ' + FLAG_GZIP + ')) return p;',
    '    if(typeof DecompressionStream === "undefined") throw new Error("this browser cannot decompress (no DecompressionStream)");',
    '    return new Response(new Blob([p]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();',
    '  }).then(function(out){ postMessage({id: d.id, buf: out}, [out]); },',
    '          function(err){ delete keys[d.key]; postMessage({id: d.id, error: String((err && err.message) || err || "decrypt failed")}); });',
    '};'
  ].join('\n');
  var worker = null, workerFailed = false, workerReady = false, nextId = 1, pending = {};
  function getWorker(){
    if(worker || workerFailed) return worker;
    try {
      var url = URL.createObjectURL(new Blob([WORKER_SRC], {type: 'text/javascript'}));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = function(e){
        var d = e.data;
        if(d && d.ready){ workerReady = true; return; }
        var p = pending[d.id];
        if(!p) return;
        delete pending[d.id];
        //A failed AES-GCM check arrives as an OperationError with an empty message: say what it means.
        if(d.error != null) p.reject(new Error(d.error || 'wrong key or damaged file'));
        else p.resolve(d.buf);
      };
      worker.onerror = function(){
        //The worker could not start (CSP): everything still waiting, and everything after, runs here.
        workerFailed = true; worker = null;
        var waiting = pending; pending = {};
        Object.keys(waiting).forEach(function(id){
          var w = waiting[id];
          if(w.u) decryptHere(w.u, w.key).then(w.resolve, w.reject);
          else w.reject(new Error('the decrypt worker failed'));
        });
      };
    } catch(e){ workerFailed = true; worker = null; }
    return worker;
  }

  //ArrayBuffer (encrypted or not) → Promise<ArrayBuffer> of the plain file. `transfer` hands the
  //buffer to the worker instead of copying it (the caller must not use it afterwards).
  function decrypt(buf, keyB64, transfer){
    var u = new Uint8Array(buf);
    if(!isEncrypted(u)) return Promise.resolve(buf);
    if(!keyB64) return Promise.reject(new Error('the file is encrypted and objects.json has no key for it'));
    if(u[4] !== 1) return Promise.reject(new Error('unsupported encrypted file version ' + u[4]));
    if(!subtle()){
      if(!warned){
        warned = true;
        console.error('[a-land] this world\'s objects are encrypted and can only be decrypted on a page served over ' +
                      'https:// or from localhost (the browser hides crypto.subtle elsewhere). Objects will not render.');
      }
      return Promise.reject(new Error('no crypto.subtle (not a secure context)'));
    }
    var w = (typeof Worker !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) ? getWorker() : null;
    if(!w) return decryptHere(u, keyB64);
    return new Promise(function(resolve, reject){
      var id = nextId++;
      //Transferred only once the worker has said it is running: until then a CSP that refuses it can
      //still fail it, and the job must stay here to be redone on the main thread.
      var give = transfer && workerReady;
      pending[id] = {resolve: resolve, reject: reject, key: keyB64, u: give ? null : u};
      try { w.postMessage({id: id, buf: buf, key: keyB64}, give ? [buf] : []); }
      catch(e){ delete pending[id]; decryptHere(u, keyB64).then(resolve, reject); }
    });
  }

  //Fetch `url` and decrypt it. Rejects on HTTP errors as well as on a failed decrypt.
  function fetchBytes(url, keyB64){
    return fetch(url, {credentials: 'same-origin'}).then(function(r){
      if(!r.ok) throw new Error(url + ' → HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(function(buf){ return decrypt(buf, keyB64, true); });
  }

  ALand.runtime.AssetCrypto = {
    isEncrypted: isEncrypted,
    decrypt: decrypt,
    fetchBytes: fetchBytes,
    available: function(){ return !!subtle(); }
  };
})();
