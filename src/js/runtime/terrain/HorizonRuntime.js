//HorizonRuntime — rebuild the terrain's sun-shadow atlas ON THE CLIENT, from height
//tiles, instead of downloading a baked one.
//
//WHY. The exported atlas was a 55.6 MB PNG — bigger than the entire height pyramid it is
//derived from, re-fetched on every load (serve.py sends `no-store`), and until it landed
//the ground had no self-shadow at all. But the horizon field is a pure function of the
//heightfield and nothing else — no lights, no astronomy, no materials; the editor's own
//`_horizonFingerprint` says exactly that — and every module needed to compute it already
//ships. So compute it. Measured against the file it replaces (greenfield, 4096 m world):
//
//    rebuilt from lod-0 tiles (34 MB)   mean |dAngle| 0.003 deg   shadow coverage +-0.00pp
//    rebuilt from lod-2 tiles (2.5 MB)  mean |dAngle| 0.284 deg   shadow coverage +-0.5pp
//
//i.e. the cheap one is indistinguishable under a 0.03 rad penumbra, for 1/22nd of the
//bytes the PNG cost.
//
//WHICH LOD IS NOT A QUALITY KNOB — IT FALLS OUT OF THE RESOLUTION. The sweep runs on an
//n x n grid; over a 4096 m world at n = 1024 that is one sample every 4 m, which IS one
//lod-2 texel. Feeding it lod-0 would download 16x the bytes only to average them straight
//back down to 4 m spacing. So the source lod is chosen to MATCH the grid spacing (see
//pickSourceLod), and the way to buy detail is to raise `resolution` — which drops the lod
//on its own and costs sweep time quadratically. `sourceLod` in the descriptor overrides it
//for anyone who wants byte-parity with the old file.
//
//WHERE THE WORK HAPPENS. Tiles are fetched, decoded and assembled ONCE here on the main
//thread (a few tens of ms; the inflate is async anyway), then the grid is cloned to N
//shard workers that each sweep a slice of the compass. 24 azimuths over 4 shards turns a
//6-second freeze into ~1.5 s off-thread. Each shard returns its raw sweep; the atlas
//layout is done here, once, by HorizonShadow.buildAtlas({into}).
//
//THE OUTPUT IS THE OLD OUTPUT. build() resolves the same object LightReader.loadHorizon
//used to resolve — {data, texW, texH, cols, rows, K, w, h, worldX, worldZ} — so
//TerrainDirector.setHorizonShadow needs no adapter and there is nothing for the two paths
//to drift apart on. The editor gets this for free: the director calls
//adoptExportedLighting on both sides, so the same rebuild that a compiled build runs is
//what puts a shadow in the viewport before anyone presses Bake.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  //This file's own URL, captured at LOAD time — `document.currentScript` is null by the
  //time any callback runs. The worker sits next to us in the same directory, in both the
  //editor's /src/js tree and a build's lib/ tree, so one relative resolve covers both.
  var SELF_URL = (typeof document !== 'undefined' && document.currentScript)
    ? document.currentScript.src : null;

  var DEFAULTS = {
    resolution: 1024,   //grid side. The editor bakes at min(1024, nativeBakeResolution).
    azimuths:   24,     //must match what the editor previewed, or the two disagree by a bin
    soft:       0.03,   //penumbra half-width, radians. A shader constant, not baked data.
    shards:     0       //0 = pick from hardwareConcurrency
  };

  //Pick the height LOD whose texel spacing matches the bake grid's cell spacing.
  //  spacing(lod) = (tile world span at that lod) / (texels per tile) = spacing0 * 2^lod
  //Rounded in log space, then clamped to what the pyramid actually has. Pure — the tests
  //drive it with plain numbers.
  function pickSourceLod(worldX, tileSize, maxLod, resolution){
    if(!(worldX > 0) || !(tileSize > 0) || !(resolution > 0)) return 0;
    var spacing0 = 1;                                  //a lod-0 tile spans tileSize world units over tileSize texels
    var target = worldX / resolution;
    var lod = Math.round(Math.log(target / spacing0) / Math.LN2);
    if(!isFinite(lod) || lod < 0) lod = 0;
    if(maxLod >= 0 && lod > maxLod) lod = maxLod;
    return lod;
  }
  T.HorizonRuntime = { pickSourceLod: pickSourceLod };

  //--- height grid ------------------------------------------------------------------
  //One tile, from the render cache if the streamer already has it (the coarse lods
  //usually are, and a cached tile is the LIVE composite — journal and bake grids
  //already applied), else fetched and decoded by hand.
  //
  //NOT decodeHeightmapPng: that one goes through an Image + canvas, allocates a
  //THREE.DataTexture we would immediately throw away, and cannot run anywhere but the
  //main thread with a DOM. PngDecode is the runtime's byte-exact decoder; the 24-bit
  //unpack below is the same three lines HeightmapDecoder uses.
  function fetchTile(director, lod, tx, ty){
    var tileMath = ALand.core.tileMath;
    //⚠ IN THE EDITOR, NEITHER THE CACHE NOR director._urlForTile IS "WHAT A BUILD SHIPS".
    //The editor streams the PRISTINE sidecar (tiles/height-src, routed by its _urlForTile
    //override) and composes the layer stack on top by folding — so at map load, when this
    //runs, its resident tiles are the bare pre-edit ground. On starry-desert that is a flat
    //seabed: the full sweep read it, found "perfectly level", refused, and left the coarse
    //preview installed for good (the coarse pass only looked right because it happened to
    //fetch the baked lod-2 tile before the override existed). The editor sets
    //ALand.runtime.horizonReadsDisk; then read tiles/height straight off the map's own
    //source template — the last save, exactly what a compiled world fetches.
    var fromDisk = !!(ALand.runtime && ALand.runtime.horizonReadsDisk);
    if(!fromDisk){
      var cached = director.heightCache && director.heightCache.get(tileMath.tileId(lod, tx, ty));
      if(cached && cached.data) return Promise.resolve(cached);
    }
    var TD = ALand.runtime.director && ALand.runtime.director.TerrainDirector;
    var url = (fromDisk && TD) ? TD.prototype._urlForTile.call(director, 'height', lod, tx, ty)
                               : director._urlForTile('height', lod, tx, ty);
    return fetch(url).then(function(r){
      if(!r.ok) throw new Error('height ' + r.status);
      return r.arrayBuffer();
    }).then(function(buf){
      return ALand.runtime.streaming.decodePngRGBA(new Uint8Array(buf));
    }).then(function(png){
      var n = png.w * png.h, src = png.data, out = new Float32Array(n);
      //ONE definition of the 24-bit divisor, in HeightmapDecoder — but read at CALL time from
      //another file, so a page that forgets to load it gets `undefined`, every height becomes
      //NaN, and the sweep returns NO_HORIZON for every texel: a perfectly well-formed atlas
      //that shadows NOTHING, at any hour, with no error anywhere. Cost a debugging round.
      //Fail loudly instead — this is a packaging bug, not a data condition.
      var inv = ALand.runtime.streaming.HEIGHT_INV_24BIT;
      if(!(inv > 0)) throw new Error('HEIGHT_INV_24BIT missing — is runtime/streaming/HeightmapDecoder.js loaded?');
      for(var i = 0; i < n; i++){
        var o = i * 4;
        out[i] = (src[o] * 65536 + src[o + 1] * 256 + src[o + 2]) * inv;
      }
      return { data: out, width: png.w, height: png.h };
    })['catch'](function(e){
      //A missing tile is a real condition the assembler diffuses over; a broken DECODE is
      //not, and swallowing it silently is how the above stayed invisible.
      if(e && e.message && e.message.indexOf('HEIGHT_INV_24BIT') === 0)
        console.error('[a-land HorizonRuntime]', e.message);
      return null;
    });
  }

  //Is this grid something a skyline can be measured on? A whole-world height field that is
  //all-NaN (a decode that quietly failed) or perfectly level (every tile 404'd and got
  //diffused from nothing) both sweep to NO_HORIZON everywhere — an atlas that is the right
  //size, the right shape, and shadows nothing ever. Say so rather than uploading it.
  function _gridLooksReal(grid, n){
    var lo = Infinity, hi = -Infinity, bad = 0;
    var step = Math.max(1, (n / 128) | 0);          //a sample is enough to spot a dead field
    for(var j = 0; j < n; j += step){
      for(var i = 0; i < n; i += step){
        var v = grid[j * n + i];
        if(!isFinite(v)){ bad++; continue; }
        if(v < lo) lo = v;
        if(v > hi) hi = v;
      }
    }
    if(bad) return { ok: false, why: bad + ' sampled cells are NaN/Infinity' };
    if(!(hi > lo)) return { ok: false, why: 'the field is perfectly level (' + lo + ')' };
    return { ok: true, relief: hi - lo };
  }

  //n x n normalized heights over the whole world, at `lod`. The tile world span grows with
  //the lod (tileSize * 2^lod) and BakeInputAssembler takes that span directly, so one
  //assembler serves every lod — it never knew which one it was reading.
  T.HorizonRuntime.assembleGrid = function(director, n, lod){
    var A = T.BakeInputAssembler;
    if(!A) return Promise.resolve(null);
    var size = director.mapJson && director.mapJson.bounds && director.mapJson.bounds.size;
    var src = director.heightSource;
    if(!size || !src) return Promise.resolve(null);
    var span = src.tileSize * Math.pow(2, lod);
    return A.assemble({
      n: n, worldX: size[0], worldZ: size[1], tileSize: span, concurrency: 6,
      getTile: function(tx, ty){ return fetchTile(director, lod, tx, ty); }
    });
  };

  //--- the sweep --------------------------------------------------------------------
  //Split [0,K) into `shards` contiguous ranges, remainder spread over the first few so no
  //shard is ever two bins longer than another (they run in parallel; the slowest one is
  //the wall clock).
  function shardRanges(K, shards){
    var out = [], base = Math.floor(K / shards), extra = K % shards, k = 0;
    for(var i = 0; i < shards && k < K; i++){
      var c = base + (i < extra ? 1 : 0);
      if(c <= 0) continue;
      out.push({ kFrom: k, kCount: c });
      k += c;
    }
    return out;
  }

  function workerUrl(){
    if(!SELF_URL) return null;
    try { return new URL('./horizon-worker.js', SELF_URL).href; } catch(e){ return null; }
  }

  //Sweep every azimuth and lay the slices into one atlas. Workers when we can spawn them,
  //otherwise a main-thread sweep chunked by azimuth range and yielded between chunks —
  //slower and it does hitch, but a browser without workers still gets its shadows, and the
  //two paths run the SAME HorizonBake with the same params (that is what kFrom/kCount is
  //for), so they cannot produce different terrain.
  function sweep(grid, n, geom, K, shards, onProgress){
    //ONE buffer, written by every shard. buildAtlas derives the cols x rows layout from K
    //alone and each shard owns a disjoint set of slices, so they can land in any order and
    //the stitched result is bit-identical to a single whole-compass bake (asserted in
    //tests/test-lighting/horizon-shadow.test.js). Allocated up front rather than off the
    //first shard back, so a shard that resolves first can't size it from a partial K.
    var cols = Math.ceil(Math.sqrt(K)), rows = Math.ceil(K / cols);
    var atlasData = new Float32Array((cols * n) * (rows * n));
    var atlas = null;
    function place(res){ atlas = T.HorizonShadow.buildAtlas(res, { into: atlasData }); }

    var url = workerUrl();
    var canWorker = (typeof Worker !== 'undefined') && !!url;

    if(!canWorker){
      //Main-thread fallback: one range at a time, yielding so the page can paint between.
      if(!url && typeof Worker !== 'undefined')
        console.warn('[a-land HorizonRuntime] could not resolve the worker URL — sweeping on the main thread');
      var mtRanges = shardRanges(K, K);        //one bin per chunk: the finest yield we can offer
      var i = 0;
      return new Promise(function(resolve, reject){
        function step(){
          try {
            var r = mtRanges[i++];
            place(T.HorizonBake.run({ grid: grid, w: n, h: n, geom: geom,
                                      params: { azimuths: K, kFrom: r.kFrom, kCount: r.kCount } }));
          } catch(e){ reject(e); return; }
          if(onProgress) onProgress(i / mtRanges.length);
          if(i >= mtRanges.length){ resolve(atlas); return; }
          setTimeout(step, 0);
        }
        step();
      });
    }

    var ranges = shardRanges(K, shards);
    var progress = new Float64Array(ranges.length);
    return Promise.all(ranges.map(function(r, idx){
      return new Promise(function(resolve, reject){
        var w;
        try { w = new Worker(url); }
        catch(e){ reject(e); return; }
        w.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){
            progress[idx] = m.frac || 0;
            if(onProgress){
              var s = 0;
              for(var j = 0; j < progress.length; j++) s += progress[j];
              onProgress(s / progress.length);
            }
            return;
          }
          if(m.type === 'error'){ w.terminate(); reject(new Error(m.message)); return; }
          if(m.type === 'done'){
            w.terminate();
            place(m);
            resolve();
          }
        };
        w.onerror = function(e){ w.terminate(); reject(new Error((e && e.message) || 'worker failed')); };
        //A COPY of the grid per shard (structured clone, ~4 MB at n=1024). Not transferred:
        //every shard needs the whole heightfield, so handing the buffer away would leave the
        //others with nothing.
        w.postMessage({ cmd: 'sweep', grid: grid.slice(), w: n, h: n, geom: geom,
                        azimuths: K, kFrom: r.kFrom, kCount: r.kCount });
      });
    })).then(function(){ return atlas; });
  }

  //--- the public call ---------------------------------------------------------------
  //build(director, cfg) -> Promise<atlas|null>, atlas shaped exactly like the one
  //LightReader.loadHorizon used to hand back. cfg is map.json's `lighting.horizon`
  //descriptor; every field is optional.
  T.HorizonRuntime.build = function(director, cfg){
    cfg = cfg || {};
    if(!director || !director.mapJson) return Promise.resolve(null);
    if(!T.BakeInputAssembler || !T.HorizonBake || !T.HorizonShadow){
      console.warn('[a-land HorizonRuntime] bake modules not loaded — no terrain sun shadow');
      return Promise.resolve(null);
    }
    var size = director.mapJson.bounds && director.mapJson.bounds.size;
    var src = director.heightSource;
    if(!size || !src){ return Promise.resolve(null); }
    if(typeof fetch === 'undefined') return Promise.resolve(null);

    var n = (cfg.resolution | 0) || DEFAULTS.resolution;
    var K = Math.max(4, (cfg.azimuths | 0) || DEFAULTS.azimuths);
    var lod = (cfg.sourceLod != null)
      ? Math.max(0, Math.min(src.maxLod | 0, cfg.sourceLod | 0))
      : pickSourceLod(size[0], src.tileSize, src.maxLod | 0, n);
    var hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    var shards = (cfg.shards | 0) || DEFAULTS.shards || Math.max(1, Math.min(4, hw - 1));

    //vScale turns normalized [0,1] tile heights into metres. The ENCODING range, never the
    //authoring one — same call the editor's bake makes (layer-bridge.js).
    var vr = ALand.core.heightEncoding(director.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var geom = { spacingWorld: size[0] / n, vScale: vScale };
    var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var onAtlas = (typeof cfg.onAtlas === 'function') ? cfg.onAtlas : null;

    //A COARSE PASS FIRST, because the full sweep is SECONDS and until it lands the ground has
    //no self-shadow at all — a window long enough that you go looking for the shadow, find
    //nothing, and conclude it is broken. (It is exactly the window Dante's probe caught: the
    //rebuild logged AFTER the readout that said "THE SHADOW IS OFF".) A quarter-resolution
    //grid is a SIXTEENTH of the work and reads from a lod that is a handful of tiles, so it
    //lands in a few hundred ms; the full one replaces it in place moments later. The skyline
    //is a smooth field, so the coarse version is not a placeholder pattern — it is the same
    //shadow with softer contact edges.
    var coarseStep = Promise.resolve(null);
    if(onAtlas && cfg.coarse !== false && n >= 256){
      var cn = n >> 2;
      var cLod = (cfg.sourceLod != null) ? lod
        : pickSourceLod(size[0], src.tileSize, src.maxLod | 0, cn);
      coarseStep = T.HorizonRuntime.assembleGrid(director, cn, cLod).then(function(cg){
        if(!cg || !_gridLooksReal(cg, cn).ok) return null;
        return sweep(cg, cn, { spacingWorld: size[0] / cn, vScale: vScale }, K, shards, null)
          .then(function(a){
            if(!a) return null;
            a.worldX = size[0]; a.worldZ = size[1]; a.sourceLod = cLod; a.coarse = true;
            a.ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            onAtlas(a);
            return a;
          });
      })['catch'](function(){ return null; });   //a failed preview must never sink the real one
    }

    return coarseStep.then(function(){
      return T.HorizonRuntime.assembleGrid(director, n, lod);
    }).then(function(grid){
      if(!grid){
        console.warn('[a-land HorizonRuntime] no height tiles readable at lod ' + lod +
                     ' — no terrain sun shadow');
        return null;
      }
      var look = _gridLooksReal(grid, n);
      if(!look.ok){
        console.error('[a-land HorizonRuntime] the assembled height grid is not usable (' +
                      look.why + ') — refusing to build an atlas that would shadow nothing. ' +
                      'Check that tiles/height/' + lod + '/ is being served.');
        return null;
      }
      return sweep(grid, n, geom, K, shards, cfg.onProgress || null).then(function(atlas){
        if(!atlas) return null;
        atlas.worldX = size[0];
        atlas.worldZ = size[1];
        atlas.sourceLod = lod;
        atlas.ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        if(onAtlas) onAtlas(atlas);
        return atlas;
      });
    })['catch'](function(e){
      console.warn('[a-land HorizonRuntime] rebuild failed:', e);
      return null;
    });
  };

  //--- the readout -------------------------------------------------------------------
  //ONE function, called by the editor and by a compiled build, so a screenshot from each
  //can be compared on numbers rather than on impressions. The thing it exists to catch:
  //the two are usually being looked at AT DIFFERENT SUN ALTITUDES, and this terrain casts
  //nothing above ~25 degrees (0.00% shadowed at 60, ~12% at 15, ~38% at 8).
  ALand.debug = ALand.debug || {};
  ALand.debug.horizonReport = function(director){
    if(!director && typeof document !== 'undefined'){
      //Whatever <a-land-terrain> is on the page. Typing a director reference into a console
      //is exactly the friction that stops the comparison from being run.
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var c = el && el.components && el.components['land-terrain'];
      director = (c && c.director) || null;
    }
    if(!director){ console.warn('[a-land] horizonReport: no director'); return null; }
    var a = director._horizonAtlas;
    //⚠ "NONE" and "still sweeping" are NOT the same state and want opposite responses, but
    //they look identical in the uniforms (u_horizonOn 0 either way). A readout taken in the
    //first seconds of a load reported THE SHADOW IS OFF while the rebuild was mid-flight,
    //and its own completion line printed underneath — so say which it is.
    var rb = director._horizonRebuild;
    var out = {
      atlas: a ? (a.w + '×' + a.h + ' × ' + a.K + ' azimuths, extent ' +
                  Math.round(a.worldX || 0) + '×' + Math.round(a.worldZ || 0) +
                  (a.sourceLod != null ? ', rebuilt from lod ' + a.sourceLod : ', editor bake') +
                  (a.coarse ? ' (COARSE preview — the full sweep is still running)' : '') +
                  (a.ms ? ' in ' + (a.ms / 1000).toFixed(1) + 's' : ''))
                : (rb && rb.state === 'running'
                    ? 'REBUILDING — ' + ((Date.now() - rb.startedAt) / 1000).toFixed(1) + 's so far, ask again'
                    : 'NONE'),
      rebuild: rb ? rb.state : 'not started',
      on: !!(director._horizonTex && a && director._horizonPreview !== false),
      soft: (director._horizonSoft != null ? director._horizonSoft : 0.03)
    };

    //The sun ACTUALLY reaching the shader: three computes a directional light's direction
    //as (worldPos - target.worldPos), which is where a foreign sky aiming its light at the
    //CAMERA showed up as a 22-56 degree error that swung as you flew (see
    //land-terrain._anchorForeignSun). Read it the same way the renderer will.
    var sun = director._findSun ? director._findSun() : null;
    if(sun){
      var p = new THREE.Vector3(), q = new THREE.Vector3();
      sun.getWorldPosition(p);
      if(sun.target) sun.target.getWorldPosition(q);
      var d = p.sub(q).normalize();
      var ang = T.HorizonShadow.sunAngles({ x: d.x, y: d.y, z: d.z });
      out.sunAltitudeDeg = +(ang.altitude * 180 / Math.PI).toFixed(2);
      out.sunAzimuthDeg = +(((ang.azimuth * 180 / Math.PI) % 360 + 360) % 360).toFixed(2);
      out.sunIntensity = +(sun.intensity || 0).toFixed(3);
      //⚠ A SECOND SHADOW SYSTEM, WHICH MUST BE OFF. a-land shadows terrain from the horizon
      //bake and objects from TerrainSunCSM; three's own shadow map for this light is a
      //separate, coarser pass that terrain.frag ALSO multiplies in (getShadow, beside
      //horizonShadow and sunObjectShadow). Anything casting into both is shadowed twice by
      //two different resolutions and biases — doubled silhouettes and an over-dark core,
      //worst exactly where you look closest. _anchorForeignSun turns it off; this is how you
      //confirm it actually ran, because a sibling that publishes its light late enough can be
      //anchored on a later poll and nothing says so afterwards.
      out.sunCastsThreeShadow = !!sun.castShadow;
      out.sunAnchored = !!(sun.userData && sun.userData.alandSunAnchored);
      if(out.sunCastsThreeShadow){
        out.WARN_DOUBLE_SHADOW = "three's shadow map is ALSO on for this light — whatever sets " +
          'castShadow on its meshes is being shadowed twice. a-land casters do not need it: ' +
          'they render through the CSM caster layer.';
      }

      //⚠⚠ TWO SUNS, AND THEY ARE NOT THE SAME OBJECT. The line above is the sun the SHADOW is
      //computed from — the directional light's own world direction. The PHOTOMETRY is metered
      //from a different source entirely: SkyEnvironment.skyAltitude(), which asks a-starry-sky
      //where the sun is. Nothing keeps the two in step, and a disagreement is invisible in every
      //other readout because each half is internally consistent.
      //
      //It matters most at exactly the altitude where the horizon shadow is worth having. The
      //shadow test is "is the sun BELOW the baked horizon angle", so a shadow evaluated at a
      //HIGHER sun than the one actually lighting the scene under-shadows — objects and ground
      //stay brighter in shade than the light reaching them says they should. And the lux curve
      //is steep down here: near 12 degrees, ONE degree is about 8% of the sun's illuminance.
      //
      //So print both and the delta, side by side, at ONE instant. Comparing two console calls
      //taken minutes apart cannot answer this — the sun really does move between them.
      var SE = ALand.runtime && ALand.runtime.SkyEnvironment;
      var lit = (SE && typeof SE.skyAltitude === 'function') ? SE.skyAltitude() : null;
      if(typeof lit === 'number'){
        out.litAltitudeDeg = +(lit * 180 / Math.PI).toFixed(2);
        out.altitudeDeltaDeg = +(out.sunAltitudeDeg - out.litAltitudeDeg).toFixed(2);
        //A tenth of a degree is smoothing and sampling noise. Half a degree is not.
        if(Math.abs(out.altitudeDeltaDeg) > 0.5){
          out.WARN = 'the shadow and the photometry disagree about where the sun is by ' +
                     out.altitudeDeltaDeg + ' deg — shade will not match the light reaching it';
        }
      }
      //What the shader multiplies by: three folds intensity into the colour it uploads.
      var c = sun.color;
      out.sunLuminance = c ? +((0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) * sun.intensity).toFixed(3) : null;

      if(a && out.on){
        //Predicted coverage at THIS sun, straight off the live atlas. Sampled on a stride
        //because it is a readout, not a render — but never below 128 samples a side, since
        //a shadow blob is tens of texels wide and coarse sampling turns it into speckle.
        var step = Math.max(1, Math.floor(a.w / 256)), shadowed = 0, total = 0;
        for(var j = 0; j < a.h; j += step){
          for(var i = 0; i < a.w; i += step){
            var lit = T.HorizonShadow.sampleShadow(a, (i + 0.5) / a.w, (j + 0.5) / a.h,
                                                   ang.azimuth, ang.altitude, out.soft);
            if(lit < 0.5) shadowed++;
            total++;
          }
        }
        out.shadowedPct = +(shadowed / total * 100).toFixed(2);
      }
    } else {
      out.sunAltitudeDeg = null;
    }

    //Sun vs sky. ⚠ `analyticSky` in terrain.frag zeroes the ambient AND all hemisphere
    //lights the moment a dome is captured (u_envOn), so when `envOn` is true the numbers
    //below are NOT what lights the scene — the IBL dome is, and it has no scalar to read
    //(it lives in a PMREM cube; sampling it would mean a GPU readback). Both the editor and
    //a-starry-sky capture a dome, so expect envOn on BOTH sides: what actually differs
    //between them is sunLuminance and, far more often, sunAltitudeDeg.
    var patch = director.patches && director.patches[0];
    var u = patch && patch.material && patch.material.uniforms;
    out.envOn = !!(u && u.u_envOn && u.u_envOn.value > 0.5);
    var amb = 0, root = director.sceneEl && director.sceneEl.object3D;
    if(root) root.traverse(function(o){
      if(o.isAmbientLight || o.isHemisphereLight) amb += (o.intensity || 0);
    });
    out.analyticAmbient = +amb.toFixed(3);
    if(!out.envOn && amb > 0 && out.sunLuminance != null)
      out.sunOverSky = +(out.sunLuminance / amb).toFixed(2);

    console.log('[a-land horizon]', out);
    return out;
  };
})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = ALand.runtime.terrain.HorizonRuntime;
}
