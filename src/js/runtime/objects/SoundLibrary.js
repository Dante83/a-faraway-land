//SoundLibrary — the project's importable audio clips (browse + import side).
//
//The sound sibling of ObjectLibrary: it owns the list of audio clips the user can browse
//and reference from emitters. It imports .ogg/.mp3/.wav files in-browser (object URLs for
//playback), decodes them via Web Audio for a duration + a small waveform thumbnail, and
//holds each clip's default ACOUSTIC PROFILE. Placement/rendering of emitters is NOT here —
//that's the sound-mode bridge + EmitterGizmos.
//
//Clip config vs soundscape.json (echo-engine's frozen contract): a clip's `gain` is the
//per-asset loudness that serialises to `assets[].gain`; the RANGE/MODEL params
//(refDistance/maxDistance/distanceModel/loop) are per-emitter in the manifest, so they live
//here as DEFAULTS copied onto each emitter that references the clip. There is no authored
//falloff — echo-engine derives distance gain from these params at runtime.
//
//Classic ES5 module style (matches ObjectLibrary.js): a constructor on ALand.runtime, no
//framework deps beyond an optional AudioContext for decode/thumbnails.

ALand.runtime = ALand.runtime || {};

ALand.runtime.SoundLibrary = function(){
  this.assets = [];          //[{ id, name, kind:'Imported', url, file, format, duration, thumbnail, folder, config }]
  this.onAssetsChanged = null;
  this._seq = 0;
  this._actx = undefined;    //lazily-created AudioContext (null if unavailable)
};

//Default per-clip acoustic profile. gain → assets[].gain (loudness); the rest are emitter
//defaults (range/model/loop) copied at placement. Kept in one place so import + reload agree.
ALand.runtime.SoundLibrary.defaultConfig = function(){
  return {gain: 1, refDistance: 1, maxDistance: 60, distanceModel: 'inverse', loop: true};
};

//How far away a clip is audible at "normal volume", in metres — the calibration behind the
//editor's range rings. Inverts echo-engine's distanceGain (spatializer/audio-math.js): find
//the distance where the clip's effective gain (config.gain × emitter volume trim) falls to
//AUDIBLE_EPS (~-34 dB, quiet-room threshold). Echo clamps distance to maxDistance — beyond it
//gain stops falling — so the radius also caps there. Pure + headless (unit-testable).
ALand.runtime.SoundLibrary.AUDIBLE_EPS = 0.02;
ALand.runtime.SoundLibrary.audibleRadius = function(config, volumeTrim){
  var c = config || {};
  var G = (c.gain != null ? c.gain : 1) * (volumeTrim != null ? volumeTrim : 1);
  var eps = ALand.runtime.SoundLibrary.AUDIBLE_EPS;
  var ref = c.refDistance != null ? c.refDistance : 1;
  var max = c.maxDistance != null ? c.maxDistance : 10000;
  if(!(G > eps)) return 0;                            //inaudible even at the source
  var model = c.distanceModel || 'inverse', d;
  if(model === 'linear') d = max;                     //linear hits 0 exactly at maxDistance
  else if(model === 'exponential') d = ref * (G / eps);         //(d/ref)^-1 = eps/G
  else d = ref + ref * (G / eps - 1);                 //inverse: ref/(ref+(d-ref)) = eps/G
  return Math.min(d, max);
};

ALand.runtime.SoundLibrary.prototype._changed = function(){
  if(this.onAssetsChanged) this.onAssetsChanged();
};

ALand.runtime.SoundLibrary.prototype.getAssets = function(){ return this.assets; };

ALand.runtime.SoundLibrary.prototype.getAsset = function(id){
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id) return this.assets[i]; }
  return null;
};

//Merge config (gain/refDistance/maxDistance/distanceModel/loop) onto a clip.
ALand.runtime.SoundLibrary.prototype.setConfig = function(id, patch){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      var c = this.assets[i].config || (this.assets[i].config = ALand.runtime.SoundLibrary.defaultConfig());
      for(var k in patch){ if(patch.hasOwnProperty(k)) c[k] = patch[k]; }
      this._changed();
      return;
    }
  }
};

//Remove a clip (revokes its blob URL). Fires onAssetsChanged. Returns true if removed.
ALand.runtime.SoundLibrary.prototype.removeAsset = function(id){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      if(this.assets[i].url) URL.revokeObjectURL(this.assets[i].url);
      this.assets.splice(i, 1);
      this._changed();
      return true;
    }
  }
  return false;
};

//Assign a clip to a folder (or null to unfile). Fires onAssetsChanged.
ALand.runtime.SoundLibrary.prototype.setFolder = function(id, folderId){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){ this.assets[i].folder = folderId || null; this._changed(); return; }
  }
};

//Lazily create (once) a shared AudioContext for decode + thumbnails. null if unavailable
//(headless / no Web Audio) — imports still succeed, just without duration/waveform.
ALand.runtime.SoundLibrary.prototype._ensureAudioCtx = function(){
  if(this._actx !== undefined) return this._actx;
  var AC = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
  try { this._actx = AC ? new AC() : null; } catch(e){ this._actx = null; }
  return this._actx;
};

//WHERE A STREAM IS ACTUALLY FETCHED FROM — one definition, used by the export (what ships)
//and by the editor's audition (what you hear), so the two cannot disagree about a station.
//
//Almost no public radio endpoint sends Access-Control-Allow-Origin, and without it Web Audio
//renders silence. The durable fix is to relay the stream through a server you control; this
//is where that relay is expressed, so it travels with the project instead of living in
//someone's memory.
//
//`proxy` is either a TEMPLATE containing {url} (substituted, URI-encoded) or a plain PREFIX
//(the encoded URL is appended). Both forms cover the usual shapes:
//    /radio?url={url}                → same-origin relay with a query parameter
//    https://mygame.example/relay/   → absolute relay that takes the URL as a suffix
//    /radio/ocremix                  → a FIXED endpoint: no {url}, nothing appended, because
//                                      a prefix with no separator is treated as the whole
//                                      address when it has no trailing / or ?
//Returns the raw url when no proxy is configured.
ALand.runtime.SoundLibrary.streamUrlFor = function(url, proxy){
  if(!url) return url;
  if(!proxy) return url;
  if(proxy.indexOf('{url}') >= 0) return proxy.replace('{url}', encodeURIComponent(url));
  //A prefix only appends when it looks like one; otherwise it IS the endpoint.
  var last = proxy.charAt(proxy.length - 1);
  if(last === '/' || last === '?' || last === '&' || last === '=') return proxy + encodeURIComponent(url);
  return proxy;
};

//Add a LIVE STREAM as a clip — an internet radio station, an Icecast/HLS endpoint, any URL
//that keeps producing audio. It is a clip like any other, so a point emitter, a line emitter
//or an ambient bed can all point at it with no schema change: what differs is only that the
//runtime plays it through a MediaElement instead of decoding it into memory.
//
//No file, no waveform, no duration — a broadcast has no length. The range ring still works,
//because that is derived from the config, not from the audio.
ALand.runtime.SoundLibrary.prototype.addStream = function(spec){
  spec = spec || {};
  var url = (spec.url || '').trim();
  if(!url) return null;
  var cfg = ALand.runtime.SoundLibrary.defaultConfig();
  cfg.stream = true;
  cfg.loop = false;                      //a broadcast doesn't loop; it just continues
  //Optional relay this station is fetched through — see streamUrlFor. Travels with the
  //project and ships in the manifest, so a build points at your server, not the station's.
  if(spec.proxy) cfg.proxy = spec.proxy;
  var asset = {
    id: 'snd-' + (++this._seq),
    name: spec.name || _alStreamName(url),
    kind: 'Stream',
    url: url,
    file: null,
    format: 'stream',
    duration: null,
    thumbnail: null,
    folder: spec.folder || null,
    config: cfg,
    _failed: false
  };
  this.assets.push(asset);
  this._changed();
  return asset;
};

//A readable default name from a URL, so the library doesn't fill up with "stream", "stream".
function _alStreamName(url){
  try {
    var u = url.replace(/^[a-z]+:\/\//i, '').split(/[?#]/)[0];
    var host = u.split('/')[0].replace(/^www\./, '');
    var last = u.split('/').filter(Boolean).pop() || '';
    if(last && last !== host && !/^\d+$/.test(last)) return last.replace(/\.[^.]+$/, '');
    return host;
  } catch(e){ return 'stream'; }
}

//Import one or more picked audio files. Accepts common web-audio containers. Returns the
//count queued; fires onAssetsChanged immediately (so the tile shows) and again once each
//clip decodes (duration + waveform). Decode failures leave the clip usable (URL plays),
//just without metadata.
//opts (optional): { folder } — file the new clips straight into that folder (the open one).
ALand.runtime.SoundLibrary.prototype.importFiles = function(fileList, opts){
  var self = this, folder = (opts && opts.folder) || null;
  var files = Array.prototype.slice.call(fileList || []);
  var queued = 0;
  files.forEach(function(file){
    if(!/\.(ogg|oga|mp3|wav|m4a|aac|flac|webm|opus)$/i.test(file.name)) return;
    queued++;
    var ext = (file.name.match(/\.([^.]+)$/) || [])[1];
    var asset = {
      id: 'snd-' + (++self._seq),
      name: file.name.replace(/\.[^.]+$/, ''),
      kind: 'Imported',
      url: URL.createObjectURL(file),
      file: file,
      format: ext ? ext.toLowerCase() : 'audio',
      duration: null,
      thumbnail: null,
      folder: folder,
      config: ALand.runtime.SoundLibrary.defaultConfig(),
      _failed: false
    };
    self.assets.push(asset);
    self._changed();
    self._decodeFromFile(asset, file);
  });
  return queued;
};

//Read a File → ArrayBuffer → decode for duration + waveform. Best-effort.
ALand.runtime.SoundLibrary.prototype._decodeFromFile = function(asset, file){
  var self = this;
  if(typeof FileReader === 'undefined'){ return; }
  var reader = new FileReader();
  reader.onload = function(){ self._decodeBuffer(asset, reader.result); };
  reader.onerror = function(){ asset._failed = true; self._changed(); };
  reader.readAsArrayBuffer(file);
};

//Decode an ArrayBuffer (a copy — decodeAudioData detaches its input) into duration +
//waveform on the asset. Shared by import + reload.
ALand.runtime.SoundLibrary.prototype._decodeBuffer = function(asset, buffer){
  var self = this;
  var actx = self._ensureAudioCtx();
  if(!actx || !buffer){ self._changed(); return; }
  try {
    actx.decodeAudioData(buffer.slice(0), function(audioBuf){
      asset.duration = audioBuf.duration;
      try { asset.thumbnail = self._renderWaveform(audioBuf); } catch(e){}
      self._changed();
    }, function(){ self._changed(); });
  } catch(e){ self._changed(); }
};

//Render a small peak waveform to a PNG data-URL (channel 0). null in headless.
ALand.runtime.SoundLibrary.prototype._renderWaveform = function(audioBuf){
  if(typeof document === 'undefined') return null;
  var W = 160, H = 48;
  var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  var cx = cv.getContext('2d');
  cx.clearRect(0, 0, W, H);
  var ch = audioBuf.getChannelData(0);
  var step = Math.max(1, Math.floor(ch.length / W));
  cx.strokeStyle = '#7cd6c8'; cx.lineWidth = 1;
  cx.beginPath();
  for(var x = 0; x < W; x++){
    var min = 1, max = -1, base = x * step;
    for(var i = 0; i < step; i++){ var v = ch[base + i] || 0; if(v < min) min = v; if(v > max) max = v; }
    var y1 = (1 - (max * 0.5 + 0.5)) * H, y2 = (1 - (min * 0.5 + 0.5)) * H;
    cx.moveTo(x + 0.5, y1); cx.lineTo(x + 0.5, y2 + 0.5);
  }
  cx.stroke();
  return cv.toDataURL('image/png');
};

//Re-import a previously-saved clip from raw bytes, KEEPING its id + config (so emitters that
//reference the id still resolve on project reload). Rebuilds a playable blob URL. Marks the
//asset persisted so a re-save doesn't rewrite it. cb(true|false) when metadata decode settles.
ALand.runtime.SoundLibrary.prototype.importBuffer = function(buffer, meta, cb){
  var self = this; meta = meta || {};
  if(meta.id){ var n = parseInt(String(meta.id).replace(/^snd-/, ''), 10); if(n > self._seq) self._seq = n; }
  var mime = _alSoundMime(meta.format);
  var blob = (typeof Blob !== 'undefined' && buffer) ? new Blob([buffer], {type: mime}) : null;
  var asset = {
    id: meta.id || ('snd-' + (++self._seq)),
    name: meta.name || 'sound',
    kind: 'Imported',
    url: blob ? URL.createObjectURL(blob) : null,
    file: null,
    format: meta.format || 'audio',
    duration: meta.duration || null,
    thumbnail: null,
    folder: meta.folder || null,
    config: meta.config || ALand.runtime.SoundLibrary.defaultConfig(),
    _failed: false, _persisted: true, _persistFile: meta.file || null
  };
  self.assets.push(asset);
  if(buffer && self._ensureAudioCtx()){
    var actx = self._actx;
    try {
      actx.decodeAudioData(buffer.slice(0), function(ab){
        asset.duration = ab.duration;
        try { asset.thumbnail = self._renderWaveform(ab); } catch(e){}
        self._changed(); if(cb) cb(true);
      }, function(){ self._changed(); if(cb) cb(false); });
    } catch(e){ self._changed(); if(cb) cb(false); }
  } else { self._changed(); if(cb) cb(!!asset.url); }
};

//Audition a clip through a plain <audio> element (streams the blob URL — no decode needed).
//One preview at a time: starting a new one stops the last. onEnd fires when playback finishes
//or is stopped, so UI play-buttons can reset. Returns true if playback started.
ALand.runtime.SoundLibrary.prototype.preview = function(id, onEnd){
  this.stopPreview();
  var asset = this.getAsset(id);
  if(!asset || !asset.url || typeof Audio === 'undefined') return false;
  var el = new Audio(asset.url);
  this._previewEl = el;
  this._previewEnd = onEnd || null;
  var self = this;
  el.onended = function(){ if(self._previewEl === el) self.stopPreview(); };
  try { el.play(); } catch(e){ this.stopPreview(); return false; }
  return true;
};

ALand.runtime.SoundLibrary.prototype.stopPreview = function(){
  var el = this._previewEl, end = this._previewEnd;
  this._previewEl = null; this._previewEnd = null;
  if(el){ try { el.pause(); } catch(e){} }
  if(end){ try { end(); } catch(e){} }
};

//Free blob URLs (e.g. on project close). Safe to call once.
ALand.runtime.SoundLibrary.prototype.dispose = function(){
  this.stopPreview();
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].url) URL.revokeObjectURL(this.assets[i].url);
  }
  if(this._actx && this._actx.close){ try { this._actx.close(); } catch(e){} }
  this._actx = undefined;
};

//MIME for a container extension (for rebuilding a blob URL from persisted bytes).
function _alSoundMime(fmt){
  switch(String(fmt || '').toLowerCase()){
    case 'ogg': case 'oga': case 'opus': return 'audio/ogg';
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'm4a': case 'aac': return 'audio/mp4';
    case 'flac': return 'audio/flac';
    case 'webm': return 'audio/webm';
    default: return 'audio/*';
  }
}
