//editor/src/audition — listen-here preview: the REAL echo-engine runtime in the editor.
//
//"I can't sample how it sounds" → press Listen. This drives echo-engine's ThreadedEngine
//on the NO-WORKER main-thread path (feature-identical fallback; no COOP/COEP, no worker
//URLs) with:
//   listener  = the editor camera, pose pushed every rAF (HRTF orientation + world position)
//   emitters  = the visible sound layers, via the SAME SoundscapeExport.build that writes
//               soundscape.json — what ships is what you hear, just with blob URLs
//   acoustics = the latest SoundProbeBake result (B._acousticBake), fed through echo's own
//               probe-field.fromPacked; no bake yet → distance/HRTF-only preview
//   clips     = SoundLibrary blob URLs, fetch+decodeAudioData'd into a per-asset cache
//
//Voice policy mirrors echo's SceneAdapter: manifest ids are strings but engine slots are
//numeric (slot index IS sourceId, per the thread schema), so a free-list maps in-range
//emitters (streaming.selectActive, 1 Hz) onto slots — spawn on enter, free on leave.
//
//Refresh seams (called by layer-bridge): _soundsChanged() after a committed sound-layer
//recompute (move/place/delete/volume → hot-reload, no re-bake needed); _onBake() when a
//probe bake lands (the probe field is the only part that needs re-baking).
//
//Classic ES5 script; loads after layer-bridge.js (reads B._buildSoundPlan).

(function(){
  var B = window.ALandEditor = window.ALandEditor || {};

  var A = B.audition = {
    active: false,
    state: 'idle',       //idle | starting | running | error
    error: null,
    volume: 1,           //master gain (the leftrail slider)
    radius: 400,         //selectActive stream radius, metres
    _ctx: null, _engine: null,
    _manifest: null,
    _slots: null,        //manifest emitter id → { id: slotIndex, entry }
    _freeIds: null,
    _buffers: {},        //assetId → { buffer } | { pending } | { failed }
    _assetUrl: null, _assetGain: null,
    _raf: null, _policyTimer: null
  };

  function _echoReady(){
    return !!(window.Echo && Echo.runtime && Echo.runtime.ThreadedEngine &&
              Echo.runtime.streaming && Echo.core && Echo.core.bake);
  }

  //--- listener pose (editor camera) ------------------------------------------
  var _v = null, _q = null, _f = null, _u = null;
  function _camPos(){
    var cam = B.director && B.director.camera;
    if(!cam || !window.THREE) return { x: 0, y: 0, z: 0 };
    _v = _v || new THREE.Vector3();
    cam.getWorldPosition(_v);
    return { x: _v.x, y: _v.y, z: _v.z };
  }
  function _listenLoop(){
    if(!A.active) return;
    var cam = B.director && B.director.camera;
    if(cam && window.THREE){
      _v = _v || new THREE.Vector3(); _q = _q || new THREE.Quaternion();
      _f = _f || new THREE.Vector3(); _u = _u || new THREE.Vector3();
      cam.getWorldPosition(_v); cam.getWorldQuaternion(_q);
      _f.set(0, 0, -1).applyQuaternion(_q);
      _u.set(0, 1, 0).applyQuaternion(_q);
      A._engine.setListener({ x: _v.x, y: _v.y, z: _v.z },
        { fx: _f.x, fy: _f.y, fz: _f.z, ux: _u.x, uy: _u.y, uz: _u.z });
    }
    A._raf = requestAnimationFrame(_listenLoop);
  }

  //--- manifest (in-memory soundscape.json) ------------------------------------
  //VISIBLE sound layers only (what you see is what you hear) — exportSoundscape takes all.
  function _buildManifest(){
    var plan = B._buildSoundPlan ? B._buildSoundPlan() : [];
    var emitters = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++) emitters.push(insts[i]);
    }
    var mapJson = (B.director && B.director.mapJson) || {};
    return ALand.runtime.SoundscapeExport.build({
      bounds: mapJson.bounds,
      emitters: emitters,
      soundAssets: (B.sounds && B.sounds.getAssets) ? B.sounds.getAssets() : [],
      materials: mapJson.materials || [],
      heightAt: function(x, z){ return B.director.getHeightAt(x, z); },
      assetUrl: function(a){ return a.url || a.id; }   //blob URL, not the disk path
    });
  }
  function _indexAssets(){
    A._assetUrl = {}; A._assetGain = {};
    var assets = (A._manifest && A._manifest.assets) || [];
    for(var i = 0; i < assets.length; i++){
      A._assetUrl[assets[i].id] = assets[i].url;
      A._assetGain[assets[i].id] = (assets[i].gain != null) ? assets[i].gain : 1;
    }
  }

  //--- clip decode cache --------------------------------------------------------
  //Returns the decoded AudioBuffer or null (decode in flight / failed). A finished decode
  //re-runs the policy so the emitter starts without waiting for the next 1 Hz tick.
  function _bufferFor(assetId){
    var c = A._buffers[assetId];
    if(c) return c.buffer || null;
    var url = A._assetUrl && A._assetUrl[assetId];
    if(!url){ A._buffers[assetId] = { failed: true }; return null; }
    A._buffers[assetId] = { pending: true };
    fetch(url)
      .then(function(r){ return r.arrayBuffer(); })
      .then(function(buf){
        return new Promise(function(res, rej){ A._ctx.decodeAudioData(buf, res, rej); });
      })
      .then(function(decoded){ A._buffers[assetId] = { buffer: decoded }; _policy(); },
            function(err){
              A._buffers[assetId] = { failed: true };
              console.warn('[a-land audition] clip decode failed:', assetId, err);
            });
    return null;
  }

  //--- voice policy (SceneAdapter.sync, editor-flavored) -------------------------
  //Push the current slot table to the resolver as plain descriptors (fromEntry rebuilds
  //them). The clip's configured gain folds into the emitter volume here — echo doesn't
  //consume assets[].gain yet, and the editor's range rings already assume it's audible.
  function _pushEmitters(){
    var out = [];
    for(var k in A._slots){
      if(!A._slots.hasOwnProperty(k)) continue;
      var L = A._slots[k], e = L.entry, d = {};
      for(var kk in e) if(e.hasOwnProperty(kk)) d[kk] = e[kk];
      d.id = L.id;
      var g = A._assetGain[e.assetId];
      if(g != null && g !== 1) d.volume = (d.volume != null ? d.volume : 1) * g;
      out.push(d);
    }
    A._engine.setEmitters(out);
  }
  function _policy(){
    if(!A.active || !A._manifest) return;
    var entries = A._manifest.emitters || [];
    var active = Echo.runtime.streaming.selectActive(entries, _camPos(), A.radius);
    var now = {}, changed = false, i, k;
    for(i = 0; i < active.length; i++){
      var entry = active[i], key = entry.id;
      now[key] = 1;
      var live = A._slots[key];
      if(!live){
        var buf = _bufferFor(entry.assetId);
        if(!buf) continue;                       //still decoding — retried on decode/next tick
        var id = A._freeIds.pop();
        if(id == null) continue;                 //voice budget exhausted
        A._engine.spawn(id, buf, { loop: entry.loop !== false });
        A._slots[key] = { id: id, entry: entry };
        changed = true;
      } else if(live.entry !== entry){
        live.entry = entry;                      //refreshed manifest: moved/edited emitter
        changed = true;
      }
    }
    for(k in A._slots){
      if(!A._slots.hasOwnProperty(k) || now[k]) continue;
      A._engine.free(A._slots[k].id);
      A._freeIds.push(A._slots[k].id);
      delete A._slots[k];
      changed = true;
    }
    if(changed) _pushEmitters();
  }

  //--- refresh seams (layer-bridge calls these) ----------------------------------
  //Committed sound-layer change: rebuild the manifest + re-sync immediately (emitter
  //moves hot-reload into the live engine — they don't touch the probe field).
  A._soundsChanged = function(){
    if(!A.active) return;
    A._manifest = _buildManifest();
    _indexAssets();
    _policy();
  };
  //A probe bake landed (or was cleared): feed it through echo's own loader. fromPacked
  //returns null on a header/floats mismatch → engine degrades to distance-only, correctly.
  A._onBake = function(){
    if(!A._engine) return;
    var res = B._acousticBake && B._acousticBake.result;
    var field = (res && res.probes) ? Echo.core.bake.probeField.fromPacked(res, res.probes) : null;
    A._engine.setProbeField(field);
  };

  //--- public surface -------------------------------------------------------------
  //Must be called from a user gesture (the Listen button) — AudioContext autoplay policy.
  A.start = function(){
    if(A.active) return Promise.resolve(true);
    if(!_echoReady() || !B.director || !(window.ALand && ALand.runtime.SoundscapeExport)){
      A.state = 'error'; A.error = 'echo-engine not loaded';
      return Promise.resolve(false);
    }
    try {
      A._ctx = A._ctx || new (window.AudioContext || window.webkitAudioContext)();
    } catch(e){
      A.state = 'error'; A.error = 'AudioContext unavailable';
      return Promise.resolve(false);
    }
    A.state = 'starting'; A.error = null;
    if(!A._engine) A._engine = Echo.runtime.ThreadedEngine.create(A._ctx, { sab: false, worker: false, worklet: false });
    A._slots = {}; A._freeIds = [];
    for(var i = A._engine.maxSources - 1; i >= 0; i--) A._freeIds.push(i);
    var resume = (A._ctx.state === 'suspended') ? A._ctx.resume() : Promise.resolve();
    return resume
      .then(function(){ return A._engine.start(); })
      .then(function(){
        A.active = true; A.state = 'running';
        A._engine.engine.setMasterGain(A.volume);
        A._onBake();                              //adopt an existing bake, if any
        A._manifest = _buildManifest();
        _indexAssets();
        _policy();
        _listenLoop();
        A._policyTimer = setInterval(_policy, 1000);
        if(B.onChange) B.onChange();
        return true;
      })['catch'](function(err){
        A.state = 'error'; A.error = String(err && err.message || err);
        console.error('[a-land audition] start failed:', err);
        return false;
      });
  };

  A.stop = function(){
    if(!A.active && A.state !== 'starting') return;
    A.active = false; A.state = 'idle';
    if(A._policyTimer){ clearInterval(A._policyTimer); A._policyTimer = null; }
    if(A._raf){ cancelAnimationFrame(A._raf); A._raf = null; }
    if(A._engine){
      for(var k in A._slots) if(A._slots.hasOwnProperty(k)){ try { A._engine.free(A._slots[k].id); } catch(e){} }
      A._engine.setEmitters([]);
      A._engine.stop();
    }
    A._slots = {};
    if(A._ctx && A._ctx.state === 'running') A._ctx.suspend();
    if(B.onChange) B.onChange();
  };

  A.setVolume = function(v){
    A.volume = Math.max(0, Math.min(2, v));
    if(A._engine && A.active) A._engine.engine.setMasterGain(A.volume);
  };

  //HUD readout for the leftrail block: voices playing, whether baked acoustics are live.
  A.describe = function(){
    var n = 0; for(var k in A._slots) if(A._slots.hasOwnProperty(k)) n++;
    return {
      state: A.state, error: A.error, voices: n,
      baked: !!(A._engine && A._engine._lastProbeField),
      emitters: (A._manifest && A._manifest.emitters) ? A._manifest.emitters.length : 0
    };
  };
})();
