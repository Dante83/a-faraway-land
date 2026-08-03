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
    //The world situation emitter conditions are auditioned against. In the shipped runtime
    //the GAME supplies this (echo-soundscape.setContext); in the editor there is no game, so
    //the author picks it from the Listen panel and hears a night-only owl appear when they
    //flip to Night. null values stay unconstrained, matching echo's permissive default.
    previewCtx: { timeOfDay: null, weather: null, waterZone: null, wind: null },
    _ctx: null, _engine: null,
    _manifest: null,
    _slots: null,        //manifest emitter id → { id: slotIndex, entry }
    _freeIds: null,
    _buffers: {},        //assetId → { buffer } | { pending } | { failed }
    _assetUrl: null,
    _raf: null, _policyTimer: null
  };

  function _echoReady(){
    return !!(window.Echo && Echo.runtime && Echo.runtime.ThreadedEngine &&
              Echo.runtime.streaming && Echo.core && Echo.core.bake);
  }

  //Ecotope transients live in the TOP slots of the voice table, placed emitters in the rest.
  //A fixed split (rather than a shared free-list) keeps a burst of scatter from starving the
  //sources the author actually placed, and caps how much of the mix randomness can occupy.
  var ECO_SLOTS = 8;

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
    //Ecotope scatter: periodic/jittered emitters fire from here, so an authored interval is
    //audible WHILE authoring it. Randomness you can't hear can't be tuned.
    if(A._ecoActive){
      var now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      var dt = A._ecoT ? Math.min(0.25, (now - A._ecoT) / 1000) : 0;
      A._ecoT = now;
      if(dt > 0){
        var live = A._engine.tickEcotope(dt, A.previewCtx, function(assetId){
          //Kick a decode on first need; `true` means "ready enough to place" once cached.
          return _bufferFor(assetId) ? true : null;
        });
        //Only re-push when the transient set actually changed — otherwise every frame would
        //rebuild the whole emitter list.
        var n = live ? live.length : 0;
        if(n !== A._ecoN){ A._ecoN = n; _pushEmitters(); }
      }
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
  //Only the URL map lives here now — loudness folding moved to echo's R.assetVolume
  //(see _pushEmitters), so there is no second copy of that arithmetic to drift.
  function _indexAssets(){
    A._assetUrl = {};
    var assets = (A._manifest && A._manifest.assets) || [];
    for(var i = 0; i < assets.length; i++) A._assetUrl[assets[i].id] = assets[i].url;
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

  //--- live streams (internet radio) ---------------------------------------------
  //Streams bypass the decode cache entirely: nothing is fetched into memory, an <audio>
  //element does the buffering. One element per asset, forever — echo caches a
  //MediaElementSource on it, and creating a second for the same element throws.
  A._isStream = function(assetId){
    var a = (B.sounds && B.sounds.getAsset) ? B.sounds.getAsset(assetId) : null;
    return !!(a && a.config && a.config.stream);
  };

  //Editor playback URL for a stream. Order matters, and it is the honest order:
  //  1. A CONFIGURED relay wins — that is what will ship, so auditioning anything else would
  //     mean the editor testing a path the game never takes.
  //  2. Otherwise the dev-server relay, which fakes the CORS header so authoring works at all.
  //  3. Same-origin URLs are already fine and are left alone.
  A.streamUrl = function(url, cfg){
    if(!url) return url;
    if(cfg && cfg.proxy) return ALand.runtime.SoundLibrary.streamUrlFor(url, cfg.proxy);
    if(/^\//.test(url)) return url;
    return '/stream-proxy?url=' + encodeURIComponent(url);
  };

  //"Will this station work in the SHIPPED game?" — i.e. does it send CORS headers of its
  //own, without our relay. Resolves { ok, corsOk, status }. This is the honest half: the
  //editor can fake CORS, a compiled build cannot, and finding that out after export is a bad
  //day. Answered by the relay, which reports the UPSTREAM's headers, not its own.
  A.checkStream = function(url){
    if(!url) return Promise.resolve({ ok: false, corsOk: false, status: 0 });
    //Deliberately probes the RAW url through the dev relay, not the configured proxy: the
    //question being answered is "does the station itself send CORS", i.e. would this work
    //with no relay at all.
    return fetch('/stream-proxy?url=' + encodeURIComponent(url), { method: 'HEAD' })
      .then(function(r){
        return { ok: r.ok, corsOk: r.headers.get('X-Upstream-Cors') === '1', status: r.status };
      })['catch'](function(){ return { ok: false, corsOk: false, status: 0 }; });
  };
  function _streamElFor(assetId){
    A._streamEls = A._streamEls || {};
    var el = A._streamEls[assetId];
    if(el) return el;
    var a = B.sounds.getAsset(assetId);
    if(!a) return null;
    el = new Audio();
    //Without this the endpoint's audio is TAINTED and Web Audio renders silence — it plays,
    //but the graph gets nothing. The endpoint must ALSO send CORS headers, and virtually no
    //public radio station does, so in the editor we route through the dev server's relay
    //(vite streamProxyPlugin) which adds them. That makes authoring work; it does NOT make
    //the stream shippable — see A.checkStream.
    el.crossOrigin = 'anonymous';
    el.preload = 'none';
    el.src = A.streamUrl(a.url, a.config);
    A._streamEls[assetId] = el;
    return el;
  }

  //--- voice policy (SceneAdapter.sync, editor-flavored) -------------------------
  //Push the current slot table to the resolver as plain descriptors (fromEntry rebuilds
  //them). The clip's configured gain folds into the emitter volume through echo's OWN
  //helper — this used to be a local copy of that arithmetic, which is precisely why the
  //editor and the shipped build disagreed about loudness (echo dropped assets[].gain
  //entirely). One definition, both consumers: what you hear here is what ships.
  function _pushEmitters(){
    var R = Echo.runtime.streaming, index = R.indexAssets(A._manifest), out = [];
    for(var k in A._slots){
      if(!A._slots.hasOwnProperty(k)) continue;
      var L = A._slots[k], e = L.entry, d = {};
      for(var kk in e) if(e.hasOwnProperty(kk)) d[kk] = e[kk];
      d.id = L.id;
      d.volume = R.assetVolume(e, index);
      out.push(d);
    }
    //Ecotope one-shots ride the SAME emitter list as placed sources, so they resolve through
    //the identical pipeline — distance, occlusion, line-of-sight, room. A scattered bird
    //behind a hill is muffled exactly like a placed one.
    var eco = A._engine.ecotopeEmitters ? A._engine.ecotopeEmitters() : null;
    if(eco) for(var i = 0; i < eco.length && i < ECO_SLOTS; i++){
      eco[i].id = A._engine.maxSources - 1 - i;   //the reserved top slots
      out.push(eco[i]);
    }
    A._engine.setEmitters(out);
  }
  function _policy(){
    if(!A.active || !A._manifest) return;
    var entries = A._manifest.emitters || [];
    var active = Echo.runtime.streaming.selectActive(entries, _camPos(), A.radius, A.previewCtx);
    var now = {}, changed = false, i, k;
    for(i = 0; i < active.length; i++){
      var entry = active[i], key = entry.id;
      now[key] = 1;
      var live = A._slots[key];
      if(!live){
        //Live streams never decode — they play through a MediaElement, so they're ready the
        //moment the emitter comes in range.
        var streaming = A._isStream(entry.assetId);
        var buf = streaming ? null : _bufferFor(entry.assetId);
        if(!streaming && !buf) continue;         //still decoding — retried on decode/next tick
        var id = A._freeIds.pop();
        if(id == null) continue;                 //voice budget exhausted
        if(streaming) A._engine.spawnStream(id, _streamElFor(entry.assetId), {});
        else A._engine.spawn(id, buf, { loop: entry.loop !== false });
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
    _syncEcotope();
    A._pushMasks();
    _policy();
  };

  //Rebuild the ecotope pools from the manifest's ecotope[] block (interval-triggered
  //emitters fan out to there, not emitters[]). Rebuilt wholesale on every change — pools are
  //tiny and rebuilding resets their timers, which is what you want after an edit anyway.
  function _syncEcotope(){
    var pools = (A._manifest && A._manifest.ecotope) || null;
    if(!pools || !pools.length){
      A._ecoActive = false;
      if(A._engine.setEcotope) A._engine.setEcotope(null);
      if(A._ecoN){ A._ecoN = 0; }
      return;
    }
    var ECO = Echo.core.ecotope;
    var eng = new ECO.EcotopeEngine({ maxConcurrent: 8 });
    for(var i = 0; i < pools.length; i++) eng.addPool(pools[i]);
    if(A._engine.setEcotope) A._engine.setEcotope(eng);
    A._ecoActive = true;
    A._ecoT = 0; A._ecoN = 0;
  }
  //Objects moved / terrain was sculpted: the line-of-sight world changed. Cheap to re-push
  //(it's a sampler reference plus a box list), and unlike the probe field it needs no bake,
  //so occlusion tracks edits live.
  A._worldChanged = function(){ if(A.active) A._pushLineOfSight(); };

  //Painted bed regions → the engine, so a bed is audible WHILE you paint it. Rebuilt on every
  //committed sound change: the atlas is a few tens of kB and rebuilding is far simpler than
  //diffing which region moved.
  A._pushMasks = function(){
    if(!A._engine || !A._engine.setMasks) return;
    var packed = B.buildSoundMasks ? B.buildSoundMasks() : null;
    var MK = Echo.core && Echo.core.masks;
    A._engine.setMasks(packed && MK ? MK.fromPacked(packed.header, packed.bytes) : null);
  };
  //Author changed the previewed world situation (Listen panel). Re-running the policy is
  //enough: conditions gate the ACTIVE SET, so a newly-matching emitter spawns and a
  //newly-excluded one is freed — through the normal release fade, not a cut.
  A.setPreviewContext = function(patch){
    for(var k in patch) if(patch.hasOwnProperty(k)) A.previewCtx[k] = patch[k];
    if(A.active) _policy();
    return A.previewCtx;
  };
  //A probe bake landed (or was cleared): feed it through echo's own loader. fromPacked
  //returns null on a header/floats mismatch → engine degrades to distance-only, correctly.
  A._onBake = function(){
    if(!A._engine) return;
    var res = B._acousticBake && B._acousticBake.result;
    var field = (res && res.probes) ? Echo.core.bake.probeField.fromPacked(res, res.probes) : null;
    A._engine.setProbeField(field);
  };

  //Pairwise line-of-sight: the terrain sampler + the placed acoustic boxes. This is what
  //makes a HILL between you and a source audible as occlusion — the baked field only stores
  //per-probe enclosure, so two points in open air either side of a ridge read as identical
  //and cancel to nothing. Deliberately independent of the bake: it needs no probes at all.
  A._pushLineOfSight = function(){
    if(!A._engine) return;
    var d = B.director;
    A._engine.setLineOfSight({
      heightAt: (d && d.getHeightAt) ? function(x, z){ return d.getHeightAt(x, z); } : null,
      boxes: (B.getAcousticBoxes ? B.getAcousticBoxes() : null),
      samples: 24
    });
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
    //48 voices, not the default 24. Placed emitters + ecotope one-shots + (later) bed layers
    //and music all share this pool, and the editor is auditioning EVERYTHING visible at once
    //rather than what one player can hear — exhausting it silently drops sources, which
    //reads as "my emitter doesn't work". The top 8 are reserved for ecotope transients
    //(see _pushEmitters).
    if(!A._engine) A._engine = Echo.runtime.ThreadedEngine.create(A._ctx,
      { sab: false, worker: false, worklet: false, maxSources: 48, engine: { maxVoices: 48 } });
    A._slots = {}; A._freeIds = [];
    //Placed emitters draw from the LOW slots only — the top ECO_SLOTS are reserved for
    //ecotope transients (_pushEmitters writes them there). Handing the same id to both would
    //let a scattered chirp overwrite a placed source's slot mid-frame.
    for(var i = A._engine.maxSources - 1 - ECO_SLOTS; i >= 0; i--) A._freeIds.push(i);
    var resume = (A._ctx.state === 'suspended') ? A._ctx.resume() : Promise.resolve();
    return resume
      .then(function(){ return A._engine.start(); })
      .then(function(){
        A.active = true; A.state = 'running';
        A._engine.engine.setMasterGain(A.volume);
        A._onBake();                              //adopt an existing bake, if any
        A._pushLineOfSight();                     //hills + walls occlude with or without one
        A._pushMasks();                           //painted bed regions
        A._manifest = _buildManifest();
        _indexAssets();
        _syncEcotope();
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
