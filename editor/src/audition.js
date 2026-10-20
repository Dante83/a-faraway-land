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
    //⚠ `wind` is METRES PER SECOND — see AmbienceLibrary.WIND_UNIT and echo's
    //core/conditions/Conditions.js header. null means unconstrained, which is echo's
    //permissive default and NOT the same as "no wind": a gate of 0-20 m/s would match a dead
    //calm, so an author auditioning a windy-day sound has to say so.
    previewCtx: { timeOfDay: null, weather: null, waterZone: null, wind: null },
    _ctx: null, _engine: null,
    _manifest: null,
    _slots: null,        //manifest emitter id → { id: slotIndex, entry }
    _freeIds: null,
    _buffers: {},        //assetId → { buffer } | { pending } | { failed }
    _assetUrl: null,
    _raf: null, _policyTimer: null
  };

  //The context conditions are actually judged against. Identical to previewCtx except for
  //Time ▸ Sun, which follows the editor's sun slider through the same SunCycle.period a
  //shipped world uses (land-terrain api.getTimeOfDay), so a Night-only sound goes quiet as
  //you drag the sun up — what the build will do. Rebuilt per call: the 1 Hz policy and the
  //ecotope/playlist ticks all pick a slider change up within a second.
  var _ctxOut = {};
  function _condCtx(){
    var src = A.previewCtx, k;
    for(k in src) if(src.hasOwnProperty(k)) _ctxOut[k] = src[k];
    if(src.timeOfDay === 'sun'){
      var SC = ALand.core && ALand.core.SunCycle;
      _ctxOut.timeOfDay = (SC && B.getSun) ? SC.periodAt(B.getSun()) : null;
    }
    return _ctxOut;
  }
  A._condCtx = _condCtx;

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
  //Push the camera pose at the engine. Split out of the loop because it must also happen
  //ONCE BEFORE the first resolve — a PhysicsResolver starts with its listener at the world
  //ORIGIN, so pressing Listen while standing inside a painted region resolved that first
  //frame at (0,0): coverage 0, slot inactive, and the voice that had just been spawned was
  //freed by the spawn-grace rule before the loop ever reported where you actually were.
  //(It also stopped any emitter near the world corner from blaring for a frame on start.)
  function _pushListener(){
    var cam = B.director && B.director.camera;
    if(!cam || !window.THREE || !A._engine) return;
    _v = _v || new THREE.Vector3(); _q = _q || new THREE.Quaternion();
    _f = _f || new THREE.Vector3(); _u = _u || new THREE.Vector3();
    cam.getWorldPosition(_v); cam.getWorldQuaternion(_q);
    _f.set(0, 0, -1).applyQuaternion(_q);
    _u.set(0, 1, 0).applyQuaternion(_q);
    A._engine.setListener({ x: _v.x, y: _v.y, z: _v.z },
      { fx: _f.x, fy: _f.y, fz: _f.z, ux: _u.x, uy: _u.y, uz: _u.z });
    //Painted beds have no position of their own — the LISTENER's is what decides whether
    //they're audible — so the playlist ports need it cached here.
    A._listenerX = _v.x; A._listenerZ = _v.z;
  }

  function _listenLoop(){
    if(!A.active) return;
    _pushListener();
    //Ecotope scatter: periodic/jittered emitters fire from here, so an authored interval is
    //audible WHILE authoring it. Randomness you can't hear can't be tuned.
    if(A._ecoActive){
      var now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      var dt = A._ecoT ? Math.min(0.25, (now - A._ecoT) / 1000) : 0;
      A._ecoT = now;
      if(dt > 0){
        var live = A._engine.tickEcotope(dt, _condCtx(), function(assetId){
          //Kick a decode on first need; `true` means "ready enough to place" once cached.
          return _bufferFor(assetId) ? true : null;
        });
        //Only re-push when the transient set actually changed — otherwise every frame would
        //rebuild the whole emitter list.
        var n = live ? live.length : 0;
        if(n !== A._ecoN){ A._ecoN = n; _pushEmitters(); }
      }
    }
    //Sequenced beds (music / radio) advance on the same clock, for the same reason ecotope
    //does: a crossfade you can't hear while authoring can't be tuned.
    if(A._playlistsActive){
      var pnow = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      var pdt = A._plT ? Math.min(0.25, (pnow - A._plT) / 1000) : 0;
      A._plT = pnow;
      if(pdt > 0 && A._engine.tickPlaylists){
        A._engine.tickPlaylists(pdt, _condCtx());
        //Re-push only when the voice set actually turned over (a track started or ended),
        //not every frame — same rule ecotope follows above. The KEY is what is playing, not
        //just how many: a crossfade holds two voices, then one, and a straight swap at the
        //same count would otherwise leave the old track's descriptor writing the new voice's
        //slot until the next 1 Hz policy tick.
        var pls = A._engine.playlistEmitters ? A._engine.playlistEmitters() : null;
        var key = '';
        if(pls) for(var pi = 0; pi < pls.length; pi++) key += pls[pi].id + ':' + pls[pi].assetId + '|';
        if(key !== A._plKey){ A._plKey = key; _pushEmitters(); }
      }
    }
    //~4 Hz: a voice reclaimed while you were outside a region has to come back as you walk in,
    //and the 1 Hz policy tick is too coarse for that to feel like anything but a fault.
    var rnow = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if(rnow - (A._reviveAt || 0) > 250){ A._reviveAt = rnow; _reviveAll(); }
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
      beds: B.buildBedPlan ? B.buildBedPlan() : [],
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
  //
  //ONE cache, shared with the panel preview (_pvBuffer, below) — a track must not be fetched
  //and decoded twice just because it was auditioned before it was placed, and two caches
  //racing on the same key is how one of them ends up holding a `pending` that never resolves.
  function _bufferFor(assetId){ return _pvBuffer(assetId); }

  //The endless-audio descriptor for a clip, if one has been analysed. Kicks the analysis on
  //first ask so an author who sets a track to Grain and presses Listen gets it shortly after,
  //rather than never — the emitter re-checks on the next 1 Hz policy tick.
  function _textureFor(assetId, kind){
    if(!B.textures || !kind || kind === 'none') return null;
    var d = B.textures.get(assetId, kind);
    if(d) return d;
    if(B.textures.status(assetId, kind) === 'absent'){
      B.textures.analyse(assetId, kind).then(function(){ if(A.active) _policy(); });
    }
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
    //…and so do sequenced beds (music / radio). This is the difference between a `through`
    //playlist playing and a `through` playlist being audible for a quarter of a second: a
    //voice survives only while something writes its param slot each frame, and until these
    //were merged in nothing did. Their ids come off the SAME free list placed emitters use
    //(see the allocId port), so there is no id to collide with.
    var pls = A._engine.playlistEmitters ? A._engine.playlistEmitters() : null;
    if(pls) for(var j = 0; j < pls.length; j++) out.push(pls[j]);
    A._engine.setEmitters(out);
  }
  //Give a live slot its voice back when the engine has taken it away underneath us.
  //
  //THE CASE THAT MADE THIS NECESSARY, and it is not an editor quirk — the shipped adapter has
  //the same shape: an AreaEmitter whose coverage falls to zero marks its slot INACTIVE, and
  //Engine.update frees any voice whose slot is inactive. Both halves are right on their own —
  //a bed you are not standing in should not hold one of 24 voices — but nothing ever gave the
  //voice back. Walk out of a painted region and back in and it is silent for the rest of the
  //session, with the slot reading a perfectly healthy gain and no voice behind it.
  //
  //Also covers a source that simply ENDED (a clip that wasn't looping, a steal, a decode
  //swapped out from under it), which is the same failure one layer down.
  //
  //Gated on the slot being ACTIVE right now, which is what stops this thrashing: standing
  //outside the region the slot is inactive, so there is nothing to revive and no spawn/free
  //cycle every tick. Streams and textures are excluded — neither has an `active` that means
  //what it means for a buffer, and both manage their own continuity.
  function _revive(live){
    if(!A._engine || !A._engine.engine || !A._engine.engine.pool) return false;
    var entry = live.entry;
    if(!entry || entry.loop === false || A._isStream(entry.assetId)) return false;
    var v = A._engine.engine.pool.get(live.id);
    if(v && (v.active || v._texture || v.stream)) return false;
    var T = Echo.core.thread, snap = A._engine.transport && A._engine.transport.snapshot;
    if(!snap || !snap.floats) return false;
    var base = live.id * T.FIELDS_PER_SOURCE;
    if(!((snap.floats[base + T.FIELD.flags] | 0) & T.FLAG_ACTIVE)) return false;  //silent on purpose
    var buf = _bufferFor(entry.assetId);
    if(!buf) return false;
    A._engine.spawn(live.id, buf, { loop: true, playbackRate: entry.playbackRate });
    return true;
  }
  //Cheap enough to run off the render loop rather than waiting up to a second for the 1 Hz
  //policy tick — walking into a region and hearing it a beat later is exactly the kind of
  //lag that reads as "the bed is broken".
  function _reviveAll(){
    var changed = false;
    for(var k in A._slots) if(A._slots.hasOwnProperty(k) && _revive(A._slots[k])) changed = true;
    if(changed) _pushEmitters();
  }

  function _policy(){
    if(!A.active || !A._manifest) return;
    var entries = A._manifest.emitters || [];
    var active = Echo.runtime.streaming.selectActive(entries, _camPos(), A.radius, _condCtx());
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
        //Endless audio: a track asked to be synthesised rather than looped. Falls back to
        //ordinary looping when the analysis has not finished (or failed) — a repeating bed is
        //a far better failure than a silent one, and the descriptor arrives on a later tick.
        var tex = entry.synth ? _textureFor(entry.assetId, entry.synth) : null;
        if(streaming) A._engine.spawnStream(id, _streamElFor(entry.assetId), {});
        else if(tex && A._engine.engine && A._engine.engine.spawnTexture){
          A._engine.engine.spawnTexture(id, tex, { buffer: buf, playbackRate: entry.playbackRate });
        }
        else A._engine.spawn(id, buf, { loop: entry.loop !== false });
        A._slots[key] = { id: id, entry: entry };
        changed = true;
      } else {
        if(_revive(live)) changed = true;
        if(live.entry !== entry){
          live.entry = entry;                    //refreshed manifest: moved/edited emitter
          changed = true;
        }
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
    _syncPlaylists();
    _policy();
  };

  //Rebuild the sequenced beds from the manifest's playlists[] block. Like _syncEcotope this
  //rebuilds wholesale — a playlist is a handful of fields, and restarting it after an edit is
  //what you want anyway (you just changed the track order; hear it from the top).
  //
  //Ports resolve against the SAME decode cache the placed emitters use (_bufferFor), so a
  //track auditions through the identical path it will ship on.
  function _syncPlaylists(){
    var entries = (A._manifest && A._manifest.playlists) || null;
    if(!entries || !entries.length || !A._engine.setPlaylists){
      A._playlistsActive = false;
      if(A._engine.setPlaylists) A._engine.setPlaylists(null);
      return;
    }
    var MK = Echo.core.masks;
    A._engine.setPlaylists(entries, {
      //THE SAME FREE LIST placed emitters draw from. This used to be a private counter
      //starting at 1, which handed a music voice the id of an already-placed emitter — the
      //playlist then inherited that emitter's position and gain, or silenced it outright.
      //A playlist holds at most two ids at a time (its two crossfade slots), so it competes
      //for the budget exactly like any other pair of sources.
      allocId:   function(){ var id = A._freeIds.pop(); return id == null ? null : id; },
      releaseId: function(id){ if(id != null) A._freeIds.push(id); },
      //`o` carries fadeInSec — SourceVoice ramps the incoming voice over it, so a crossfade
      //is symmetric instead of a slow fade-out against a 30 ms fade-in.
      play:      function(id, buf, o){ if(A._engine.spawn) A._engine.spawn(id, buf, o); },
      release:   function(id, fade){ if(A._engine.free) A._engine.free(id, fade); },
      resolve:   function(assetId){ return _bufferFor(assetId) || null; },
      prefetch:  function(assetId){ _bufferFor(assetId); },
      coverageAt: function(maskId){
        var set = A._maskSet;
        return (set && MK) ? MK.sampleAt(set, maskId, A._listenerX || 0, A._listenerZ || 0) : 0;
      },
      durationOf: function(assetId){
        var b = _bufferFor(assetId);
        return (b && b.duration) ? b.duration : 0;
      }
    });
    A._playlistsActive = true;
    A._plT = 0;
  }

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
    //fromTiles, not the streaming loader: the editor already HAS every tile in memory (it
    //just rasterized them), so there is nothing to fetch and no PNG round trip to pay for.
    //Kept on A as well, because the playlist ports sample coverage at the listener to decide
    //whether a music bed is audible — the same set the emitters use, so they can't disagree.
    A._maskSet = (packed && MK) ? MK.fromTiles(packed.header, packed.tiles) : null;
    A._engine.setMasks(A._maskSet);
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
        //BEFORE the first policy pass, so the resolver knows where you are standing rather
        //than assuming the world origin. Pressing Listen from inside a region depends on it.
        _pushListener();
        A._manifest = _buildManifest();
        _indexAssets();
        _syncEcotope();
        //…and the sequenced beds. Pressing Listen has to start EVERY kind of source the
        //manifest describes; without this a `through` playlist only ever began after some
        //later edit happened to call _soundsChanged(), so a world you merely opened and
        //listened to had silent music with nothing to explain it.
        _syncPlaylists();
        _policy();
        _listenLoop();
        A._policyTimer = setInterval(_policy, 1000);
        if(B.onChange) B.onChange();
        return true;
      })['catch'](function(err){
        A.state = 'error'; A.error = String(err && err.message || err);
        console.error('[a-faraway-land audition] start failed:', err);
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
      //The playlist host holds voice ids of its own (its crossfade pair) and would keep
      //scheduling against a stopped engine. Dropping it here also returns those ids, so the
      //next Listen starts from a full free list rather than two short.
      if(A._engine.setPlaylists) A._engine.setPlaylists(null);
      A._playlistsActive = false;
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

  //Per-bed diagnosis, for the Listen block's Ambience readout.
  //
  //"I painted a region and hear nothing" has at least five distinct causes that are utterly
  //indistinguishable from the outside: nothing assigned to the layer, an assigned playlist
  //with no tracks, a track whose clip has gone missing, a listener standing outside the
  //painted region, and a situation gate that currently says no. Each one is a one-line
  //question the editor can answer for itself, so it should — an author guessing between five
  //silent failure modes is the actual bug behind every "ambience doesn't work" report.
  //
  //`coverage` is only meaningful while Listen is running (it needs the packed mask set and a
  //listener position), so it comes back null otherwise rather than as a misleading 0.
  A.describeBeds = function(){
    var layers = B._bedLayers ? B._bedLayers() : [];
    var MK = (typeof Echo !== 'undefined' && Echo.core) ? Echo.core.masks : null;
    var out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i], p = (l.bed && l.bed.params) || {};
      var entry = B._bedEntry ? B._bedEntry(l) : null;
      var isStream = !!(entry && entry.url !== undefined);
      var tracks = entry ? (isStream ? (entry.assetId ? [{ assetId: entry.assetId }] : []) : entry.tracks) : [];
      var missing = 0;
      for(var t = 0; t < tracks.length; t++){
        var a = (B.sounds && B.sounds.getAsset) ? B.sounds.getAsset(tracks[t].assetId) : null;
        if(!a) missing++;
      }
      var cov = null;
      if(A.active && A._maskSet && MK && p.maskId != null){
        cov = MK.sampleAt(A._maskSet, p.maskId, A._listenerX || 0, A._listenerZ || 0);
      }
      //Is this bed actually holding a voice right now? Mix beds key their slots on the
      //layer id; a `through` bed's voices live in the playlist host instead.
      var live = false, k;
      for(k in A._slots){
        if(A._slots.hasOwnProperty(k) && k.indexOf(l.id + ':') === 0){ live = true; break; }
      }
      if(!live && entry && entry.mode === 'through' && A._engine && A._engine.playlistEmitters){
        var pls = A._engine.playlistEmitters();
        live = !!(pls && pls.length);
      }
      var why = null;
      if(!entry) why = 'no playlist assigned';
      else if(!tracks.length) why = isStream ? 'stream has no URL' : 'playlist is empty';
      else if(missing === tracks.length) why = 'clips missing from the sound library';
      else if(!A.active) why = 'not listening';
      else if(cov != null && !(cov > 0)) why = 'listener is outside the painted region';
      else if(!live) why = 'loading…';
      out.push({
        id: l.id, name: l.name, entry: entry ? entry.name : null, stream: isStream,
        tracks: tracks.length, missing: missing, coverage: cov, live: live, why: why
      });
    }
    return out;
  };

  //=========================================================================================
  //PANEL PREVIEW — auditioning a playlist while you build it.
  //
  //Deliberately NOT the world engine. Listen answers "how does this sound from where I am
  //standing" — distance, occlusion, the room. The playlist panel asks a different question:
  //"is this crossfade right, is this bed too busy, does this loop show its seam?" Routing
  //that through the spatializer would colour it with a room the author is not thinking about
  //and make it depend on where the camera happens to be pointing. So this is a flat,
  //head-on preview on its own little graph.
  //
  //What it does NOT reinvent is the SCHEDULING. `through` mode drives echo's real
  //Echo.core.playlist scheduler, so the crossfade, the gap randomisation and the shuffle bag
  //you hear here are the same code that will run in the build — randomness you cannot hear is
  //randomness you cannot tune, and a preview that fakes it is worse than none.
  //=========================================================================================

  var _pv = null;   //{ ctx, master, voices:{}, pl, mode, entry, startedAt, raf, ... }

  //A preview needs an AudioContext whether or not Listen is running, and Listen SUSPENDS the
  //shared one when it stops. Reuse it (one context is cheaper, and the browser caps how many
  //you may have) but always resume it first.
  function _pvCtx(){
    try {
      A._ctx = A._ctx || new (window.AudioContext || window.webkitAudioContext)();
    } catch(e){ return null; }
    if(A._ctx.state === 'suspended') A._ctx.resume();
    return A._ctx;
  }

  //Clip URL without needing a built manifest — the panel previews clips that may not be in
  //any bed yet, so _assetUrl (populated only while Listen runs) is not enough.
  function _clipUrl(assetId){
    if(A._assetUrl && A._assetUrl[assetId]) return A._assetUrl[assetId];
    var a = (B.sounds && B.sounds.getAsset) ? B.sounds.getAsset(assetId) : null;
    return a ? a.url : null;
  }

  //Decode cache, shared with Listen so a track auditions through the identical path it will
  //ship on and is only ever decoded once. `then` fires when the buffer lands.
  function _pvBuffer(assetId, then){
    var c = A._buffers[assetId];
    if(c && c.buffer){ if(then) then(c.buffer); return c.buffer; }
    if(c && c.failed) return null;
    if(c && c.pending){ (c.waiters = c.waiters || []).push(then); return null; }
    var url = _clipUrl(assetId);
    if(!url){ A._buffers[assetId] = { failed: true }; return null; }
    var slot = A._buffers[assetId] = { pending: true, waiters: then ? [then] : [] };
    var ctx = _pvCtx(); if(!ctx) return null;
    fetch(url)
      .then(function(r){ return r.arrayBuffer(); })
      .then(function(buf){ return new Promise(function(res, rej){ ctx.decodeAudioData(buf, res, rej); }); })
      .then(function(decoded){
        var waiters = slot.waiters || [];
        A._buffers[assetId] = { buffer: decoded };
        waiters.forEach(function(fn){ try { fn(decoded); } catch(e){} });
        if(A.active) _policy();
      }, function(err){
        A._buffers[assetId] = { failed: true };
        console.warn('[a-faraway-land audition] preview decode failed:', assetId, err);
      });
    return null;
  }
  A.preloadClip = function(assetId){ return _pvBuffer(assetId); };

  //--- single-clip preview (a track row, a sound-library row) -------------------------------
  //Through SoundLibrary's own <audio> preview rather than the graph below, because that is
  //what every other clip-picker in the editor already uses and one shared "which clip is
  //previewing" is less surprising than two.
  A.previewClip = function(assetId){
    if(!B.sounds || !B.sounds.preview) return;
    A._previewClipId = assetId;
    B.sounds.preview(assetId, function(){ if(A._previewClipId === assetId) A._previewClipId = null; });
  };
  A.stopClipPreview = function(){
    A._previewClipId = null;
    if(B.sounds && B.sounds.stopPreview) B.sounds.stopPreview();
  };
  A.previewingClip = function(){ return A._previewClipId || null; };

  //--- stream preview ----------------------------------------------------------------------
  //A plain <audio>, not the graph: a stream needs no processing here, and going through Web
  //Audio would make a CORS-tainted endpoint silent — which is exactly the case an author is
  //trying to hear. Check stream is where shippability gets answered; this is just "is there
  //anything on the end of this URL".
  A.previewStream = function(entry){
    if(!entry || !entry.url) return;
    if(A._previewStreamId === entry.id){ A.stopStreamPreview(); return; }
    A.stopStreamPreview();
    var el = A._pvStreamEl || (A._pvStreamEl = new Audio());
    el.crossOrigin = 'anonymous';
    el.src = A.streamUrl(entry.url, { proxy: entry.relay || undefined });
    el.volume = Math.max(0, Math.min(1, entry.volume != null ? entry.volume : 1));
    A._previewStreamId = entry.id;
    var p = el.play();
    if(p && p['catch']) p['catch'](function(err){
      console.warn('[a-faraway-land] stream preview failed:', entry.url, err);
      A._previewStreamId = null;
    });
  };
  A.stopStreamPreview = function(){
    A._previewStreamId = null;
    if(A._pvStreamEl){ try { A._pvStreamEl.pause(); } catch(e){} }
  };
  A.previewingStream = function(){ return A._previewStreamId || null; };

  //--- playlist audition -------------------------------------------------------------------
  function _pvStopVoices(fade){
    if(!_pv) return;
    for(var k in _pv.voices){
      if(!_pv.voices.hasOwnProperty(k)) continue;
      _pvRelease(k, fade);
    }
  }

  function _pvPlay(key, buffer, opts){
    if(!_pv || !buffer) return;
    opts = opts || {};
    _pvRelease(key, 0);
    var ctx = _pv.ctx, t = ctx.currentTime;
    var g = ctx.createGain();
    var vol = opts.volume != null ? opts.volume : 1;
    //Honour fadeInSec. The scheduler emits it for every crossfade and the shipped voice
    //currently ignores it (see Phase 5) — the preview must not, or a 5 s crossfade would
    //audition as a 5 s fade-out against an instant fade-in and read as a level jump.
    var fin = opts.fadeInSec > 0 ? opts.fadeInSec : 0;
    if(fin > 0){ g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(0.0001, vol), t + fin); }
    else g.gain.setValueAtTime(vol, t);
    g.connect(_pv.master);
    var src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = !!opts.loop;
    if(opts.playbackRate) src.playbackRate.value = opts.playbackRate;
    src.connect(g);
    src.start(0, opts.offset || 0);
    _pv.voices[key] = { src: src, gain: g, startedAt: t - (opts.offset || 0),
                        duration: buffer.duration, rate: opts.playbackRate || 1 };
  }

  function _pvRelease(key, fadeSec){
    if(!_pv) return;
    var v = _pv.voices[key];
    if(!v) return;
    delete _pv.voices[key];
    var t = _pv.ctx.currentTime, fade = fadeSec > 0 ? fadeSec : 0.02;
    try {
      v.gain.gain.cancelScheduledValues(t);
      v.gain.gain.setValueAtTime(Math.max(0.0001, v.gain.gain.value), t);
      v.gain.gain.exponentialRampToValueAtTime(0.0001, t + fade);
      v.src.stop(t + fade);
    } catch(e){ try { v.src.stop(); } catch(e2){} }
  }

  //Start (or restart) auditioning one playlist/stream entry.
  A.auditionPlaylist = function(entry){
    if(!entry) return;
    A.auditionStop();
    //A stream entry has no scheduling to preview at all.
    if(entry.url !== undefined){ A.previewStream(entry); return; }
    var ctx = _pvCtx(); if(!ctx) return;
    A.stopClipPreview(); A.stopStreamPreview();

    var master = ctx.createGain();
    master.gain.value = A.volume;
    master.connect(ctx.destination);
    _pv = { ctx: ctx, master: master, voices: {}, entry: entry,
            mode: entry.mode === 'through' ? 'through' : 'together',
            host: null, pl: null, raf: null, last: 0, playing: true };

    if(_pv.mode === 'together'){
      //Every track at once, looping — the bed case. No scheduler involved: there is nothing
      //to schedule, which is precisely the difference the two mode cards describe.
      entry.tracks.forEach(function(t, i){
        _pvBuffer(t.assetId, function(buf){
          if(_pv && _pv.entry === entry && _pv.playing) _pvPlay('t' + i, buf, {
            loop: true, volume: t.volume, playbackRate: _pvRate(t)
          });
        });
      });
    } else {
      if(!Echo.core || !Echo.core.playlist || !Echo.runtime || !Echo.runtime.PlaylistHost) return;
      var spec = {
        id: entry.id, maskId: 0, order: entry.order, crossfadeSec: entry.crossfadeSec,
        gapSec: entry.gapSec,
        tracks: entry.tracks.map(function(t){
          var o = { assetId: t.assetId, volume: t.volume, playbackRate: _pvRate(t) };
          if(t.advanceAfterSec != null) o.advanceAfterSec = t.advanceAfterSec;
          return o;
        })
      };
      _pv.host = new Echo.runtime.PlaylistHost({ ports: {
        allocId: function(){ return 'pl' + (_pv.seq = (_pv.seq || 0) + 1); },
        releaseId: function(){},
        play: function(id, buf, o){ _pvPlay(id, buf, o); },
        release: function(id, fade){ _pvRelease(id, fade); },
        resolve: function(assetId){ return _pvBuffer(assetId) || null; },
        prefetch: function(assetId){ _pvBuffer(assetId); },
        //Auditioning means "I am standing in the region" — the panel is not a map.
        coverageAt: function(){ return 1; },
        durationOf: function(assetId){ var b = _pvBuffer(assetId); return (b && b.duration) ? b.duration : 0; }
      } });
      _pv.host.setPlaylists([spec]);
      _pv.pl = _pv.host.lists[0] && _pv.host.lists[0].playlist;
      //Situations are deliberately NOT applied here: the panel is auditioning the sound, and
      //silently refusing to play a night-only bed at midday would read as a broken button.
      //The Listen panel's Preview-as is where conditions are exercised.
      if(_pv.pl) _pv.pl.condition = null;
    }
    _pvLoop();
  };

  function _pvRate(t){
    var AL = ALand.runtime.AmbienceLibrary;
    return t.semitones ? AL.rateFromSemitones(t.semitones) : 1;
  }

  function _pvLoop(){
    if(!_pv) return;
    var now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    var dt = _pv.last ? Math.min(0.25, now - _pv.last) : 0;
    _pv.last = now;
    if(_pv.playing && _pv.host){ _pv.pl.setActive(true, null); _pv.host.tick(dt, null); }
    _pv.raf = requestAnimationFrame(_pvLoop);
  }

  A.auditionToggle = function(){
    if(!_pv){ return; }
    if(_pv.playing){
      //Pause: silence the voices but leave the scheduler's cursor where it is, so resuming
      //picks up the same track rather than the next one.
      _pv.playing = false;
      _pvStopVoices(0.05);
      return;
    }
    _pv.playing = true;
    if(_pv.mode === 'together'){ A.auditionPlaylist(_pv.entry); return; }
    //`through`: re-arm the CURRENT track. Without this the scheduler would keep counting
    //_elapsed through the pause and resume by advancing — press pause for a minute and you
    //come back two tracks along, having heard neither.
    if(_pv.pl) _pvArmTrack(_pv.pl._cursor < 0 ? 0 : _pv.pl._cursor);
  };

  A.auditionStop = function(){
    A.stopStreamPreview();
    if(!_pv) return;
    _pvStopVoices(0.05);
    if(_pv.raf) cancelAnimationFrame(_pv.raf);
    try { _pv.master.disconnect(); } catch(e){}
    _pv = null;
  };

  //Point the scheduler at `index` and make its next tick start that track fresh.
  //
  //Done by repositioning its OWN cursor rather than starting a track behind its back: the
  //shuffle bag and the one-track prefetch lookahead both key off that cursor, so playing
  //around it would leave the *following* transition wrong in a way that is very hard to
  //attribute to a Next button pressed a minute earlier.
  function _pvArmTrack(index){
    if(!_pv || !_pv.pl) return;
    var pl = _pv.pl, n = pl.tracks.length;
    if(!n) return;
    _pvStopVoices(0.05);
    pl._cursor = ((index - 1) % n + n) % n;   //_next() advances by one from here
    pl._bag.length = 0;                       //a stale bag would ignore the jump
    pl._playing = false; pl._hold = 0; pl._elapsed = 0;
  }
  function _pvSkip(dir){
    if(!_pv || !_pv.pl || _pv.mode !== 'through') return;
    var n = _pv.pl.tracks.length;
    if(!n) return;
    _pvArmTrack(((_pv.pl._cursor + dir) % n + n) % n);
    _pv.playing = true;
  }
  A.auditionNext = function(){ _pvSkip(1); };
  A.auditionPrev = function(){ _pvSkip(-1); };

  //Scrub within the current track. Restarts it at an offset, which is the only thing a
  //BufferSource can do — they are not seekable once started.
  A.auditionSeek = function(frac){
    if(!_pv || _pv.mode !== 'through' || !_pv.pl) return;
    var pl = _pv.pl, t = pl.tracks[pl._cursor];
    if(!t) return;
    var buf = _pvBuffer(t.assetId);
    if(!buf) return;
    var off = Math.max(0, Math.min(0.999, frac)) * buf.duration;
    var key = 'seek' + (_pv.seq = (_pv.seq || 0) + 1);
    _pvStopVoices(0.05);
    _pvPlay(key, buf, { volume: t.volume, playbackRate: _pvRate(t), offset: off });
    pl._elapsed = off;
    pl._playing = true;
  };

  //What the transport bar reads. Derived from the live voices rather than mirrored, so a
  //track that ended on its own cannot leave the readout claiming it is still playing.
  A.auditionState = function(){
    if(A._previewStreamId){
      return { entryId: A._previewStreamId, playing: true, trackIndex: 0, progress: 0, duration: 0, name: 'live stream' };
    }
    if(!_pv) return null;
    var name = '', dur = 0, elapsed = 0, idx = 0;
    if(_pv.mode === 'through' && _pv.pl){
      idx = _pv.pl._cursor;
      var t = _pv.pl.tracks[idx];
      if(t){
        var a = (B.sounds && B.sounds.getAsset) ? B.sounds.getAsset(t.assetId) : null;
        name = a ? a.name : t.assetId;
        var b = A._buffers[t.assetId];
        dur = (b && b.buffer) ? b.buffer.duration : 0;
        elapsed = _pv.pl._elapsed;
      }
    } else {
      //Loop together has no "current track" — the progress bar shows where the LONGEST loop
      //is, which is the cycle length of the whole bed.
      var n = 0;
      for(var k in _pv.voices){
        if(!_pv.voices.hasOwnProperty(k)) continue;
        n++;
        var v = _pv.voices[k];
        if(v.duration > dur){ dur = v.duration; elapsed = (_pv.ctx.currentTime - v.startedAt) % v.duration; }
      }
      name = n ? (n + (n === 1 ? ' sound' : ' sounds') + ' together') : '';
    }
    return {
      entryId: _pv.entry.id, playing: !!_pv.playing, trackIndex: idx,
      duration: dur, progress: dur > 0 ? Math.max(0, Math.min(1, elapsed / dur)) : 0,
      name: name
    };
  };

  //One call the panel makes on unmount — leaving a preview running under the world after the
  //modal closes is the kind of thing you only notice when you cannot find where it is coming
  //from.
  A.previewStopAll = function(){
    A.auditionStop();
    A.stopClipPreview();
    A.stopStreamPreview();
  };
})();
