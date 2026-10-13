//layer-bridge/sun.js — Insolation bake, horizon-map sun shadows, and the build preview.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- insolation bake (Terrain ▸ Generate) — PHASE 1 SKELETON --------------------
  //Last-used solar inputs for the bake UI (Phase 3 surfaces these in a modal). The world
  //has no location yet, so we default to a temperate northern site and the current year.
  B._insolationParams = B._insolationParams || { lat: 45, lon: 0, year: (new Date()).getUTCFullYear(), stepMinutes: 30 };

  //Sample the Sun's track over a window via the off-thread WASM engine. PHASE 1: this only
  //returns the (altitude, azimuth) track — it proves the vendored A-Starry-Sky engine loads
  //and runs IN-BROWSER and is the inner loop the real bake will accumulate over. PHASE 2/3
  //grow this into generateInsolationBake proper (horizon map + annual integration + DFT fit,
  //committed as a baked insolation mask the LayerMask 'insolation' type samples).
  //  params — { lat, lon, year, stepMinutes, startISO?, endISO? }; window defaults to the
  //           whole `year`. Returns Promise<{track:Float32Array[alt,az,...], count}|null>.
  B.sampleSunTrack = function(params, onProgress){
    params = Object.assign({}, B._insolationParams, params || {});
    B._insolationParams = { lat: params.lat, lon: params.lon, year: params.year, stepMinutes: params.stepMinutes };
    var startISO = params.startISO || (params.year + '-01-01T00:00:00Z');
    var endISO   = params.endISO   || (params.year + '-12-31T23:59:59Z');
    if(typeof Worker === 'undefined'){
      console.warn('[a-faraway-land editor] insolation: Web Workers unavailable'); return Promise.resolve(null);
    }
    return new Promise(function(resolve){
      var worker;
      try { worker = new Worker('/editor/src/insolation-worker.js'); }
      catch(err){ console.warn('[a-faraway-land editor] insolation worker spawn failed:', err); resolve(null); return; }
      worker.onmessage = function(ev){
        var m = ev.data || {};
        if(m.type === 'progress'){ if(onProgress) onProgress(m.frac, m.phase); return; }
        if(m.type === 'error'){ console.error('[a-faraway-land editor] insolation worker:', m.message); worker.terminate(); resolve(null); return; }
        if(m.type === 'done'){
          console.log('[a-faraway-land editor] sun track:', m.count, 'samples; first sun alt=' + m.firstAltDeg + '° az=' + m.firstAzDeg + '°');
          worker.terminate();
          resolve({ track: m.track, count: m.count });
        }
      };
      worker.onerror = function(err){ console.error('[a-faraway-land editor] insolation worker error:', err.message); worker.terminate(); resolve(null); };
      worker.postMessage({ cmd: 'sun-track', lat: params.lat, lon: params.lon,
                           startISO: startISO, endISO: endISO, stepMinutes: params.stepMinutes, progressEvery: 256 });
    });
  };

  //Single-state shadow-cast insolation bake. Samples the LIVE composited terrain, runs the
  //horizon + accumulation off-thread, and PARKS the resulting 0..1 field on the director as
  //`_insolationField` (same pattern as erosion's `_analysisMaps`) so downstream consumers can
  //read it. Authoring-time DRIVER only — it ships NOTHING new to the runtime reader; the next
  //sub-phase routes it into the `insolation` LayerMask (instantaneous → real cast shadows) and
  //it'll feed the AO / GI bakes. Returns Promise<{w,h,min,max,mean}|null>.
  //  params — { lat, lon, year, stepMinutes, startISO?, endISO?, resolution?, atmosphere?, azimuths? };
  //           window defaults to the summer-solstice day at the given lat (a sensible single state).
  //Read the modal's Saved settings (the .aland manifest) mapped into generateInsolationField's
  //input shape, so a bare Bake (panel button, even right after an editor reload) uses what was
  //Saved — for THIS project. They were a global localStorage key and leaked between worlds.
  function _savedInsolationDefaults(){
    var s = B.projectSettings('insolation');
    if(!s || !Object.keys(s).length) return null;
    var out = { lat: s.lat, lon: s.lon, spreadDays: s.spread, maxDays: s.maxDays,
                resolution: s.res, azimuths: s.azimuths, stepMinutes: s.step };
    if(s.doy != null){
      var yr = (new Date()).getUTCFullYear();
      var dd = new Date(Date.UTC(yr, 0, 1) + (s.doy - 1) * 86400000);
      var p = function(x){ x = '' + x; return x.length < 2 ? '0' + x : x; };
      out.date = dd.getUTCFullYear() + '-' + p(dd.getUTCMonth() + 1) + '-' + p(dd.getUTCDate());
    }
    return out;
  }

  B.generateInsolationField = function(params, onProgress){
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    //Priority: explicit params > Saved defaults (localStorage) > last-used (_insolationParams).
    params = Object.assign({}, B._insolationParams, _savedInsolationDefaults() || {}, params || {});
    B._insolationParams = { lat: params.lat, lon: params.lon, year: params.year, stepMinutes: params.stepMinutes };
    if(typeof Worker === 'undefined'){ console.warn('[a-faraway-land editor] insolation: Web Workers unavailable'); return Promise.resolve(null); }

    //Insolation/horizon fields are spatially smooth, so a reduced resolution is plenty and
    //keeps the horizon ray-march affordable (capped well under the native erosion res).
    var n = (params.resolution | 0) || Math.min(1024, B.nativeBakeResolution());
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var geom = { spacingWorld: size[0] / n, vScale: vScale };

    //Centre DAY of the Gaussian season window (default = the hemisphere's summer solstice).
    //spreadDays = σ: the field averages ±2σ days around the centre, Gaussian-weighted, so it
    //reads as "expected minutes of sun for a day around this date" rather than one exact day.
    var solDate = (params.lat >= 0 ? '-06-21' : '-12-21');
    var centerISO = params.centerISO || params.date || (params.year + solDate);
    var spreadDays = (params.spreadDays != null) ? params.spreadDays : 5;
    var stepMinutes = params.stepMinutes || 30;
    var maxDays = (params.maxDays | 0) || 31;        //day-sample budget for wide windows.
    var seed = (params.seed | 0) || 1337;            //jitter seed (deterministic bakes).

    //Remember the exact recipe so a one-click Rebake (and the auto-refresh before a full
    //bake) reproduces THIS field against the current terrain.
    B._lastInsolationParams = { lat: params.lat, lon: params.lon, year: params.year, stepMinutes: stepMinutes,
                                resolution: n, azimuths: params.azimuths || null, maxDays: maxDays, seed: seed,
                                centerISO: centerISO, spreadDays: spreadDays, metric: params.metric || 'minutes' };

    //Uniform LOD-0 input (see sampleHeightGridUniform): the old sampleHeightGrid read the
    //mixed-LOD render LRU, so a bake while zoomed out ray-marched horizons over stair-step
    //plateaus. Sampling owns the first 10% of progress; the worker's 0..1 fills the rest.
    return B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.1, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] insolation: no height sampled (terrain not streamed?)'); return null; }
        return _runBake(grid);
      });

    function _runBake(grid){
      return new Promise(function(resolve){
      //Guard overlapping bakes: a still-running worker (rapid Rebake clicks, or the pre-export
      //auto-refresh racing a manual bake) would run CONCURRENTLY and thrash CPU/GPU — exactly the
      //"gets slower the more I bake" symptom. Kill any in-flight bake before starting this one.
      if(B._insolationWorker){ try { B._insolationWorker.terminate(); } catch(e){} B._insolationWorker = null; }
      var worker;
      try { worker = new Worker('/editor/src/insolation-worker.js'); }
      catch(err){ console.warn('[a-faraway-land editor] insolation worker spawn failed:', err); resolve(null); return; }
      B._insolationWorker = worker;
      worker.onmessage = function(ev){
        var m = ev.data || {};
        if(m.type === 'progress'){ if(onProgress) onProgress(0.1 + 0.9 * m.frac, m.phase); return; }
        if(m.type === 'error'){ console.error('[a-faraway-land editor] insolation bake:', m.message); worker.terminate(); B._insolationWorker = null; resolve(null); return; }
        if(m.type === 'done' && m.cmd === 'bake'){
          worker.terminate(); B._insolationWorker = null;
          //Park the raw field (CPU consumers) and build an R8 GPU texture (the splat fold
          //samples it). 8-bit is ample for a 0..1 mask and stays linear-filterable; the
          //Float32 stays on _insolationField for any CPU/headless path.
          var fld = m.insolation, u8 = new Uint8Array(m.w * m.h);
          for(var pi = 0; pi < u8.length; pi++){ var vv = (fld[pi] * 255 + 0.5) | 0; u8[pi] = vv < 0 ? 0 : (vv > 255 ? 255 : vv); }
          var tex = new THREE.DataTexture(u8, m.w, m.h, THREE.RedFormat, THREE.UnsignedByteType);
          tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
          tex.wrapS = THREE.ClampToEdgeWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.generateMipmaps = false; tex.colorSpace = THREE.NoColorSpace; tex.needsUpdate = true;
          if(d._insolationTex && d._insolationTex.dispose) d._insolationTex.dispose();
          d._insolationField = { data: fld, w: m.w, h: m.h, worldX: size[0], worldZ: size[1],
                                 lat: params.lat, lon: params.lon, centerISO: centerISO, spreadDays: spreadDays,
                                 refMinutes: m.refMinutes || 0, metric: m.metric || 'minutes' };
          d._insolationTex = tex;
          //Persist the recipe that made this field, so Compile Land after a reload re-bakes
          //THIS sun rather than whatever is in memory (see refreshInsolationForBake).
          if(B.setBakeSetting) B.setBakeSetting('insolation', B._lastInsolationParams);
          //refMinutes = window's expected daylight length, so field·refMinutes = real minutes.
          var maxMin = (m.refMinutes || 0) * m.max, meanMin = (m.refMinutes || 0) * m.mean;
          console.log('[a-faraway-land editor] insolation ' + m.w + '×' + m.h + ' · ' + m.days + ' days · ' + m.sunSamples +
                      ' samples · refMinutes=' + Math.round(m.refMinutes || 0) +
                      ' → sun minutes/day max=' + Math.round(maxMin) + ' mean=' + Math.round(meanMin));
          //Re-fold the splat so any `insolation` mask now samples the baked field (GPU path).
          LBP._scheduleTextureRecompute();
          if(B.onChange) B.onChange();
          resolve({ w: m.w, h: m.h, min: m.min, max: m.max, mean: m.mean, refMinutes: m.refMinutes || 0 });
        }
      };
      worker.onerror = function(err){ console.error('[a-faraway-land editor] insolation worker error:', err.message); worker.terminate(); B._insolationWorker = null; resolve(null); };
      worker.postMessage({ cmd: 'bake', grid: grid, w: n, h: n, geom: geom,
                           lat: params.lat, lon: params.lon, centerISO: centerISO, spreadDays: spreadDays,
                           stepMinutes: stepMinutes, maxDays: maxDays, seed: seed,
                           params: { metric: params.metric || 'minutes' },
                           horizonParams: params.azimuths ? { azimuths: params.azimuths } : null },
                          [grid.buffer]);
      });
    }
  };

  //--- sun shadows: the horizon map ---------------------------------------------
  //Bakes the terrain's own sun shadow. NOT a shadow map: it stores, per texel, the
  //skyline angle in K directions around the compass, and the shader shadows a texel
  //whenever the sun's altitude drops below the skyline toward the sun's azimuth. So
  //ONE bake covers every sun position there will ever be — dawn, noon, midwinter — and
  //moving the sun costs nothing. It also needs no light in the scene and no astronomy;
  //it is a property of the terrain alone, which is why it lives on the terrain's own
  //worker rather than the lighting bake's.
  //Returns Promise<{texW,texH,K,ms}|null>. Object casters are NOT in here (a heightfield
  //can't represent them) — that's the shadow map's job, and the two multiply.
  //`resolution` is carried here (not just derived per call) because the SHIPPED descriptor
  //quotes it: exportHorizonShadow writes these three numbers into map.json and the client
  //sweeps with them, so what the panel previewed is what a build recomputes.
  B._horizonParams = B._horizonParams || { azimuths: 24, soft: 0.03, resolution: 0 };

  B.generateHorizonShadow = function(params, onProgress){
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    if(typeof Worker === 'undefined'){ console.warn('[a-faraway-land editor] sun shadow: Web Workers unavailable'); return Promise.resolve(null); }
    params = Object.assign({}, B._horizonParams, params || {});

    //A skyline angle is a smooth field, so the bake resolution is about how sharp a
    //CONTACT shadow reads, not about whether a distant ridge lands in the right place.
    //~4 m texels (1024 over a 4 km world) is the plan's call: a far ridge's penumbra is
    //metres wide anyway, so only shadows cast right at the foot of a cliff soften.
    var n = (params.resolution | 0) || Math.min(1024, B.nativeBakeResolution());
    B._horizonParams = { azimuths: params.azimuths, soft: params.soft, resolution: n };
    var vr = ALand.core.heightEncoding(d.mapJson);
    var geom = { spacingWorld: size[0] / n, vScale: (vr[1] - vr[0]) || 1 };
    var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());

    //Uniform LOD-0 input, same as insolation: sampling the mixed-LOD render LRU would
    //march horizons over stair-stepped plateaus wherever the camera happened to be.
    return B.sampleHeightGridUniform(n, onProgress ? function(f){ onProgress(f * 0.1, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] sun shadow: no height sampled (terrain not streamed?)'); return null; }
        return new Promise(function(resolve){
          if(B._horizonWorker){ try { B._horizonWorker.terminate(); } catch(e){} B._horizonWorker = null; }
          var worker;
          try { worker = new Worker('/editor/src/insolation-worker.js'); }
          catch(err){ console.warn('[a-faraway-land editor] sun shadow worker spawn failed:', err); resolve(null); return; }
          B._horizonWorker = worker;
          worker.onmessage = function(ev){
            var m = ev.data || {};
            if(m.type === 'progress'){ if(onProgress) onProgress(0.1 + 0.9 * m.frac, m.phase); return; }
            if(m.type === 'error'){ console.error('[a-faraway-land editor] sun shadow:', m.message); worker.terminate(); B._horizonWorker = null; resolve(null); return; }
            if(m.type === 'done' && m.cmd === 'horizon'){
              worker.terminate(); B._horizonWorker = null;
              var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
              //Stamp the world extent onto the atlas: the shader maps worldXZ -> uv with it,
              //and the atlas itself only knows about texels.
              var atlas = { data: m.data, texW: m.texW, texH: m.texH, cols: m.cols, rows: m.rows,
                            K: m.K, w: m.w, h: m.h, worldX: size[0], worldZ: size[1], ms: ms,
                            //Stamped here rather than by the ⌘B refresh that used to own it:
                            //the panel needs to know when the LAND has moved under a bake.
                            fingerprint: _horizonFingerprint() };
              B._horizonShadow = atlas;
              B.ui = B.ui || {};
              if(B.ui.horizonPreview == null) B.ui.horizonPreview = true;
              B.ui.horizonSource = 'bake';       //a fresh bake is what you want to look at
              if(d.setHorizonShadow) d.setHorizonShadow(atlas, { soft: params.soft });
              if(d.setHorizonShadowPreview) d.setHorizonShadowPreview(B.ui.horizonPreview);
              console.log('[a-faraway-land editor] sun shadow ' + m.w + '×' + m.h + ' × ' + m.K + ' azimuths → ' +
                          m.texW + '×' + m.texH + ' atlas in ' + (ms / 1000).toFixed(1) + 's');
              if(B.onChange) B.onChange();
              resolve({ texW: m.texW, texH: m.texH, K: m.K, ms: ms });
            }
          };
          worker.onerror = function(err){ console.error('[a-faraway-land editor] sun shadow worker error:', err.message); worker.terminate(); B._horizonWorker = null; resolve(null); };
          worker.postMessage({ cmd: 'horizon', grid: grid, w: n, h: n, geom: geom,
                               horizonParams: { azimuths: params.azimuths } }, [grid.buffer]);
        });
      });
  };

  B.setHorizonShadowPreview = function(on){
    B.ui = B.ui || {};
    B.ui.horizonPreview = !!on;
    if(B.director && B.director.setHorizonShadowPreview) B.director.setHorizonShadowPreview(!!on);
    if(B.onChange) B.onChange();
  };

  //The horizon field is a function of the HEIGHTFIELD and nothing else — no lights, no
  //materials, no astronomy — so its fingerprint is narrower than the lighting bake's: only
  //layers that can move the ground count, plus the world size the sweep ran over.
  function _horizonFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'terrain' && l.kind !== 'paths') continue;   //paths carve
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var size = B.getWorldSize();
    parts.push('w:' + (size ? size[0] + 'x' + size[1] : '?'));
    parts.push('k:' + (B._horizonParams && B._horizonParams.azimuths));
    return parts.join('|');
  }

  //True when the world's sun-shadow descriptor is worth writing at ⌘B — i.e. there is
  //ground to shadow. THE SUN SHADOW IS NOT OPTIONAL AUTHORING: every world with terrain
  //wants it, and once it was generated only by a button in this panel and lived only in this
  //tab's memory, so no build shipped one and `u_horizonOn` was permanently 0 in every dist
  //scene. Compiled terrain read flat for exactly that reason.
  //
  //⚠ THIS USED TO SWEEP (as refreshHorizonForBake), because the exporter had to have an
  //atlas in memory to pack into a 55.6 MB PNG. It ships a descriptor now — resolution,
  //azimuths, softness — and the client recomputes the atlas for itself in a worker, so ⌘B
  //has nothing to bake here and this is a plain predicate. The panel's Bake button still
  //calls generateHorizonShadow directly for the VIEWPORT's copy.
  B.horizonAppliesToBake = function(){
    var stack = B.layers && B.layers._stack;
    if(stack) for(var t = 0; t < stack.layers.length; t++){
      if(stack.layers[t].kind === 'terrain') return true;
    }
    return !!B._horizonShadow;
  };

  //--- what a BUILD will show, previewed in the editor -----------------------------
  //The same rebuild a compiled runtime performs (HorizonRuntime), run here so the two can be
  //compared side by side and so the Softness slider is tuned against the atlas that actually
  //ships. The director runs this by itself at map load (adoptExportedLighting) — this is the
  //on-demand re-run, for after a save or a parameter change.
  //
  //⚠ IT READS TILES FROM DISK, so it reflects the last SAVE, not unsaved terrain edits.
  //That is the point (it is what a build would fetch), but it means the two atlases can
  //legitimately disagree — see horizonSourcesDiffer.
  B.rebuildHorizonLikeRuntime = function(){
    var d = B.director;
    var HR = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.HorizonRuntime;
    if(!d || !HR) return Promise.resolve(null);
    var P = B._horizonParams || {};
    return HR.build(d, {
      resolution: P.resolution || undefined,
      azimuths: P.azimuths, soft: P.soft
    }).then(function(atlas){
      if(!atlas) return null;
      B._horizonShadowShipped = atlas;
      if(B.onChange) B.onChange();
      return atlas;
    });
  };

  //The rebuilt atlas, wherever it came from. At map load the DIRECTOR runs the rebuild on
  //its own and installs the result, so on a cold open the shipped atlas exists before this
  //bridge ever asks for one — recognisable because only HorizonRuntime stamps `sourceLod`.
  B.horizonShipped = function(){
    if(B._horizonShadowShipped) return B._horizonShadowShipped;
    var a = B.director && B.director._horizonAtlas;
    if(a && a.sourceLod != null){
      B._horizonShadowShipped = a;
      //The Preview checkbox reads B.ui.horizonPreview, which used to be initialised ONLY by
      //the bake-completion handler — so a shadow adopted at boot rendered with the box
      //UNCHECKED, and the first click set it true and appeared to do nothing. There is now
      //always a boot-time shadow, so that trap would be the normal case.
      B.ui = B.ui || {};
      if(B.ui.horizonPreview == null) B.ui.horizonPreview = (B.director._horizonPreview !== false);
      return a;
    }
    return null;
  };

  //Which atlas the viewport is actually showing. Falls back rather than reporting a
  //preference nobody can see: on a cold open there is no editor bake at all, and the panel
  //must describe the rebuild it IS looking at.
  B.horizonSourceActive = function(){
    var wanted = (B.ui && B.ui.horizonSource) || 'bake';
    if(wanted === 'shipped') return B.horizonShipped() ? 'shipped' : (B._horizonShadow ? 'bake' : 'shipped');
    return B._horizonShadow ? 'bake' : (B.horizonShipped() ? 'shipped' : 'bake');
  };

  //Which atlas the viewport is showing: the editor's own LOD-0 bake, or the rebuild a build
  //will do. Both are the same shape, so this is a straight swap — no re-bake, no reload.
  B.setHorizonSource = function(which){
    B.ui = B.ui || {};
    var atlas = (which === 'shipped') ? B.horizonShipped() : B._horizonShadow;
    if(!atlas) return false;
    B.ui.horizonSource = (which === 'shipped') ? 'shipped' : 'bake';
    if(B.director && B.director.setHorizonShadow)
      B.director.setHorizonShadow(atlas, { soft: B._horizonParams.soft });
    if(B.onChange) B.onChange();
    return true;
  };

  //The A/B readout: how far apart the two atlases are, in the two units that matter — mean
  //skyline angle, and the fraction of the world each one shadows AT THE CURRENT SUN. The
  //second is the one that settles arguments, because this kind of terrain shadows nothing
  //above ~25° of sun altitude: a comparison made at midday reads 0.00% on both sides no
  //matter what is wrong with either. Returns null until both atlases exist.
  //
  //⚠ MEMOISED, and it has to be. The panel calls this from a React render, which happens on
  //every frame of a sun-slider drag, and the honest mean walks 26 MILLION floats (~50 ms).
  //It only changes when an atlas is REPLACED, so it is keyed on identity; the coverage half
  //is strided and re-runs only when the sun has actually moved a tenth of a degree.
  B.horizonSourcesDiffer = function(){
    var a = B._horizonShadow, b = B.horizonShipped();
    var HS = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.HorizonShadow;
    if(!a || !b || !HS) return null;
    var st = B.sunState;
    var soft = (B._horizonParams && B._horizonParams.soft != null) ? B._horizonParams.soft : 0.03;
    var altKey = st ? Math.round(st.altitude * 573) : 0;      //~0.1° buckets
    var azKey = st ? Math.round(st.azimuth * 573) : 0;
    var c = B._horizonDiffCache;
    if(c && c.a === a && c.b === b && c.alt === altKey && c.az === azKey && c.soft === soft){
      c.out.staleTiles = a.fingerprint !== _horizonFingerprint();
      return c.out;
    }

    var out = { staleTiles: a.fingerprint !== _horizonFingerprint() };
    if(c && c.a === a && c.b === b){
      out.meanAngleDeg = c.out.meanAngleDeg;                  //same pair: the mean cannot have moved
    } else if(a.data.length === b.data.length){
      var sum = 0, n = a.data.length;
      for(var i = 0; i < n; i++) sum += Math.abs(a.data[i] - b.data[i]);
      out.meanAngleDeg = +(sum / n * 180 / Math.PI).toFixed(3);
    }
    if(st){
      out.sunAltitudeDeg = +(st.altitude * 180 / Math.PI).toFixed(1);
      out.bakePct = _shadowedPct(a, st.azimuth, st.altitude);
      out.shippedPct = _shadowedPct(b, st.azimuth, st.altitude);
    }
    B._horizonDiffCache = { a: a, b: b, alt: altKey, az: azKey, soft: soft, out: out };
    return out;
  };

  function _shadowedPct(atlas, az, alt){
    var HS = ALand.runtime.terrain.HorizonShadow;
    var soft = (B._horizonParams && B._horizonParams.soft != null) ? B._horizonParams.soft : 0.03;
    var step = Math.max(1, Math.floor(atlas.w / 256)), shadowed = 0, total = 0;
    for(var j = 0; j < atlas.h; j += step){
      for(var i = 0; i < atlas.w; i += step){
        if(HS.sampleShadow(atlas, (i + 0.5) / atlas.w, (j + 0.5) / atlas.h, az, alt, soft) < 0.5) shadowed++;
        total++;
      }
    }
    return +(shadowed / total * 100).toFixed(2);
  }

  //The OBJECTS' sun shadow (TerrainSunCSM's cascades). Nothing to bake — it is rasterized
  //live and re-rendered only when something changes — so this is just an on/off, for A/B'ing
  //it against the terrain's horizon shadow when one of them looks wrong.
  B.setSunObjectShadows = function(on){
    B.ui = B.ui || {};
    B.ui.sunObjectShadows = !!on;
    if(B.director) B.director._sunCsmEnabled = !!on;   //may be toggled before the CSM exists
    if(B.director && B.director.sunCSM) B.director.sunCSM.setEnabled(!!on);
    if(B.onChange) B.onChange();
  };

  B.sunObjectShadowsOn = function(){
    return !(B.ui && B.ui.sunObjectShadows === false);   //default ON
  };

  //Penumbra width, live — no re-bake (the softness is a shader constant, not baked data).
  //Re-hands whichever atlas is CURRENTLY selected: dragging this while previewing the
  //shipped rebuild must not silently swap the viewport back to the editor's own bake, or
  //the blur you tuned is not the blur that ships.
  B.setHorizonShadowSoft = function(rad){
    B._horizonParams.soft = rad;
    B.setBakeSetting('horizonSoft', rad);
    var active = (B.ui && B.ui.horizonSource === 'shipped') ? B.horizonShipped() : B._horizonShadow;
    if(!active) active = B._horizonShadow || B.horizonShipped();
    if(B.director && B.director.setHorizonShadow && active)
      B.director.setHorizonShadow(active, { soft: rad });
    if(B.onChange) B.onChange();
  };

  //True when any visible texture layer gates on an insolation mask — i.e. the baked field
  //actually affects the output and so must be kept fresh.
  B._insolationInUse = function(){
    if(!B.director) return false;
    var plan = LBP._buildTextureFoldPlan();
    for(var i = 0; i < plan.length; i++){
      var ms = L.normalizeMask(plan[i].mask), sp = LBP._gateSpecs(plan[i].maskRef);
      if(L.maskActive(ms)) sp.push(ms);
      for(var k = 0; k < sp.length; k++) if(sp[k].type === 'insolation') return true;
    }
    return false;
  };

  //Whether an insolation field has been baked at least once this session.
  B.hasInsolationField = function(){ return !!(B.director && B.director._insolationField); };

  //Re-derive the insolation field against the CURRENT terrain using the last recipe, then
  //synchronously re-fold the splat so the result is live immediately. The field is a function
  //of the surface, so erosion/sculpting since the last bake leaves it stale; this refreshes it.
  //Called on demand (the mask's Rebake button) and unconditionally before a full bake/export so
  //the shipped maps can never carry a stale sun. No-op (resolves false) when insolation isn't used.
  B.refreshInsolationForBake = function(onProgress){
    if(!B._insolationInUse()) return Promise.resolve(false);
    //The last recipe (restored from the .aland after a reload), else NOTHING explicit — so
    //generateInsolationField falls to the Saved settings. This used to fall back to
    //B._insolationParams, which is never empty (lat 45, lon 0 from boot) and is passed as
    //EXPLICIT params, the highest priority: after any reload Compile Land re-baked the sun
    //for 45°N 0°E and overrode the place/date you had saved.
    var p = B._lastInsolationParams || {};
    return B.generateInsolationField(p, onProgress).then(function(info){
      if(!info) return false;
      //Force a full re-fold NOW (don't wait on the rAF-debounced schedule) so the modified
      //splat tiles the exporter reads already carry the fresh field.
      ALand.runtime.layers.TextureCompositor.recompute(B.director, LBP._buildTextureFoldPlan(), LBP._texReplayCtx());
      return true;
    });
  };

  //Smooth a terrain layer: a whole-field multi-pass relaxation, recorded as a frozen height
  //delta op on the TARGET layer (so it's per-layer, non-destructive, and undoable like any
  //op). Reuses the bake delta path — _applyBakeDelta box-averages the grid onto coarse LODs,
  //so the smoothing stays consistent across LODs. The delta is computed against the LIVE
  //composited surface (same input as the bake), so it flattens what you currently see and
  //attributes the change to `layerId`.
  //  params — { resolution, passes (blur WIDTH 1..32), strength (0..1 ease toward smooth) }
  //  Returns Promise<layerId|null>. Blur is cheap → runs inline (no worker).
  B.generateSmooth = function(layerId, params, onProgress){
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    if(!layerId){ var al = B.layers.getActiveLayer(); layerId = al && al.id; }
    var target = layerId && B.layers._stack ? B.layers._stack.find(layerId) : null;
    if(!target || target.kind !== 'terrain' || target.root){
      console.warn('[a-faraway-land editor] smooth: needs an active terrain layer'); return Promise.resolve(null);
    }
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    params = params || {};
    var n = (params.resolution | 0) || 1024;       //smoothing is low-frequency; 1024² is plenty
    if(n < 8) n = 1024;
    var passes = Math.max(1, Math.min(32, Math.round(params.passes || 6)));
    var strength = params.strength != null ? Math.max(0, Math.min(1, params.strength)) : 0.6;

    return B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.05, 'sample'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] smooth: no height sampled (terrain not streamed?)'); return null; }
        if(onProgress) onProgress(0.05, 'sample');
        //Keep an untouched reference for the delta — the ping-pong below overwrites the
        //`grid` buffer in-place on even pass counts (one copy beats re-assembling the grid).
        var original = grid.slice();

        //`passes` 3×3 box blurs, edge-clamped, ping-ponging a→b→a… (same relaxation as the
        //brush Smooth tool, applied over the whole field).
        var a = grid, b = new Float32Array(n * n);
        for(var p = 0; p < passes; p++){
          for(var y = 0; y < n; y++){
            var y0 = y > 0 ? y - 1 : 0, y1 = y < n - 1 ? y + 1 : n - 1, rb = y * n;
            for(var x = 0; x < n; x++){
              var x0 = x > 0 ? x - 1 : 0, x1 = x < n - 1 ? x + 1 : n - 1;
              b[rb + x] = (
                a[y0 * n + x0] + a[y0 * n + x] + a[y0 * n + x1] +
                a[y  * n + x0] + a[y  * n + x] + a[y  * n + x1] +
                a[y1 * n + x0] + a[y1 * n + x] + a[y1 * n + x1]
              ) / 9;
            }
          }
          var t = a; a = b; b = t;
          if(onProgress) onProgress(0.1 + 0.8 * (p + 1) / passes, 'relax');
        }

        //delta = (smoothed − original) × strength.
        var smoothed = a;
        var delta = new Float32Array(n * n);
        for(var i = 0; i < n * n; i++){ var dv = (smoothed[i] - original[i]) * strength; delta[i] = dv; }
        if(onProgress) onProgress(0.95, 'commit');

        var bakeId = LBP._storeBakeAsset(delta, n, size);
        //appendLayerOp recomposes the terrain (full re-fold + object re-drop + texture refold),
        //so we don't call _afterDeltaCommit here — just refresh the status UI.
        B.layers.appendLayerOp(layerId, L.Operation({
          layerId: layerId, kind: 'smooth', toolId: 'smooth', params: { passes: passes, strength: strength, resolution: n },
          payload: { bakeId: bakeId, resolution: n, passes: passes, worldX: size[0], worldZ: size[1] }
        }));
        if(B.onChange) B.onChange();
        if(onProgress) onProgress(1, 'done');
        return layerId;
      });
  };

  //--- public read-out for the UI --------------------------------------------------
  //The UI reads (and, for the Insolation modal's draft + recipe, writes) this part's state
  //through these, never through B._fields directly.
  B.getHorizonShadow = function(){ return B._horizonShadow || null; };
  B.getHorizonParams = function(){ return B._horizonParams || null; };
  //The baked insolation field ({ data, w, h, worldX, worldZ, … }) the mask + read-outs sample.
  B.getInsolationField = function(){ return (B.director && B.director._insolationField) || null; };
  B.getInsolationParams = function(){ return B._insolationParams || null; };   //the last BAKED field's params
  //The recipe Bake / Rebake runs (generateInsolationField's input shape).
  B.getInsolationRecipe = function(){ return B._lastInsolationParams || null; };
  B.setInsolationRecipe = function(p){ B._lastInsolationParams = p; };
  //The Insolation modal's unsaved settings, kept for the session so close/reopen keeps them.
  B.getInsolationDraft = function(){ return B._insolationDraft || null; };
  B.setInsolationDraft = function(d){ B._insolationDraft = d; };
})();
