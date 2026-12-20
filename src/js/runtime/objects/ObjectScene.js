//ObjectScene — load a compiled build's placed objects and hand them to the ObjectInstancer.
//
//THE SEAM THIS FILLS. In the editor, placed objects reach the screen through a chain that is
//all authoring: the layer store holds op logs, ObjectCompositor.fold replays them into an
//instance list, ObjectLibrary owns the imported assets, and layer-bridge wires the three
//together on every edit. A dist build has none of that — it must not, since shipping op logs
//would mean shipping the authoring history and replaying it just to reach a state the
//compiler already knew (see compile.js's header on why layers.json is refused).
//
//So the compiler folds instead, exactly as it does for lights: `objects.json` in a build is
//the ANSWER — resolved instances, per layer, plus the asset table they name. This module is
//the reader for that file, and it is the whole objects runtime: fetch the manifest, load each
//referenced GLB, hand ObjectInstancer a plan. Everything after that is machinery the editor
//already exercises — the instancer, its LOD binning, ObjectMaterial adoption, the conform
//attributes — which is the point of doing it this way rather than writing a second renderer.
//
//WHY IT LIVES IN THE RUNTIME AND NOT IN dist/index.html. A hand-written page (the
//green-field-test harness, an example, anything a user writes) gets objects for free by
//loading the same <a-land-terrain>. Putting the fetch in the generated index.html would mean
//only the generated page ever had them.
//
//NULL-SAFE BY DESIGN: a build with no objects.json, an unreadable one, or a GLB that 404s
//each degrade to "fewer objects", never to a throw. A world whose trees fail to load is still
//a world; one that throws during setup is a black screen.
//
//Classic ES5, THREE from the A-Frame global (which is also where GLTFLoader comes from).

ALand.runtime = ALand.runtime || {};

(function(){

  //Resolve `rel` against the directory holding `mapUrl`. The build is relocatable — it may be
  //served from any subdirectory of any host — so every path in it is relative to the map, and
  //nothing may assume the page's own directory (the green-field-test page keeps the build in
  //assets/dist/ and itself at the root).
  function _siblingOf(mapUrl, rel){
    var base = String(mapUrl || '').replace(/[?#].*$/, '');
    var cut = base.lastIndexOf('/');
    return (cut === -1 ? '' : base.slice(0, cut + 1)) + rel;
  }

  //ONE loader for every asset, KTX2 + meshopt configured: ALand.runtime.gltfLoader
  //(ObjectLibrary.js), shared with the editor's import path so both read the same files. A fresh
  //GLTFLoader per GLB would throw away its parse caches and could not read either extension.
  //
  //COMPRESSED OBJECT TEXTURES. Compile Land (editor/optimize-dist.mjs) re-encodes a GLB's opaque
  //textures as Basis UASTC (KHR_texture_basisu) when the machine has a KTX2 encoder, and bakes a
  //.ktx2 beside each opaque Materials-tab map; imported GLBs may arrive in KTX2 already. A-Frame's
  //THREE carries the KTX2Loader, which transcodes them to BC7 / ASTC / ETC2 (whatever this GPU
  //takes, RGBA8 if none) with the same transcoder the terrain uses (lib/vendor/, see MaterialKTX2).
  //One KTX2Loader, shared: it owns a worker pool. Null (and every texture loads as it always has)
  //when any piece is missing.
  function _rendererOf(director){
    return (director && director.sceneEl && director.sceneEl.renderer) || null;
  }
  function _gltfLoader(director){
    return ALand.runtime.gltfLoader ? ALand.runtime.gltfLoader(_rendererOf(director)) : null;
  }
  //No KTX2: for the -fallback.glb retry, so a transcoder that failed once is not asked again.
  function _gltfLoaderPlain(){
    return ALand.runtime.gltfLoader ? ALand.runtime.gltfLoader(null, {ktx2: false}) : null;
  }
  function _ktx2Loader(director){
    return ALand.runtime.ktx2Loader ? ALand.runtime.ktx2Loader(_rendererOf(director)) : null;
  }

  //`fallback` (optional): the same model with ordinary textures (<name>-fallback.glb), tried when
  //`url` cannot load — in practice, when its KTX2 textures cannot be transcoded here.
  //`key` (optional): the asset's key from objects.json `crypto.keys` — the build encrypted its object
  //files (AssetCrypto). The file is fetched and decrypted here and PARSED from memory: no blob URL,
  //so the plain bytes are never addressable and there is no extra copy to revoke.
  function _loadGltf(url, director, fallback, key){
    var AC = ALand.runtime.AssetCrypto;
    var once = function(L, u){
      if(key){
        if(!AC) return Promise.resolve({error: new Error('encrypted build without AssetCrypto.js')});
        return AC.fetchBytes(u, key).then(function(buf){
          return new Promise(function(resolve){
            //Resource path for any relative URI inside the file (a GLB has none; a .gltf would).
            L.parse(buf, u.replace(/[?#].*$/, '').replace(/[^/]*$/, ''),
              function(gltf){ resolve(gltf && gltf.scene ? gltf : null); },
              function(err){ resolve({error: err}); });
          });
        }, function(err){ return {error: err}; });
      }
      return new Promise(function(resolve){
        L.load(u, function(gltf){ resolve(gltf && gltf.scene ? gltf : null); },
          undefined,
          function(err){ resolve({error: err}); });
      });
    };
    var L = _gltfLoader(director);
    if(!L){
      console.warn('[a-land objects] THREE.GLTFLoader is not present — no objects will render');
      return Promise.resolve(null);
    }
    var useFallback = function(why){
      console.warn('[a-land objects] ' + url + ': ' + why + '; using its uncompressed fallback');
      return once(_gltfLoaderPlain(), fallback).then(function(f){
        if(f && !f.error) return f;
        console.warn('[a-land objects] failed to load ' + fallback, f && f.error);
        return null;
      });
    };
    //A model with a fallback has KTX2 textures. Make sure the transcoder is actually here first:
    //GLTFLoader does NOT fail a model whose textures fail — it logs "Couldn't load texture" and
    //hands back the model with those maps missing, which would draw untextured objects.
    var K2 = _ktx2Loader(director);
    var ready = (fallback && K2 && K2.init) ? K2.init().then(function(){ return true; }, function(){ return false; })
                                                  : Promise.resolve(true);
    return ready.then(function(ok){
      if(!ok) return useFallback('the KTX2 transcoder could not be loaded');
      return once(L, url).then(function(r){
        if(r && !r.error){
          //...and that every texture the file declares did arrive (one this GPU's transcode failed).
          var lost = fallback ? _missingMaps(r) : 0;
          if(lost) return useFallback(lost + ' texture(s) did not load');
          return r;
        }
        if(fallback) return useFallback('it could not load (' + ((r && r.error && r.error.message) || 'no scene') + ')');
        console.warn('[a-land objects] failed to load ' + url, r && r.error);
        return null;      //one dead asset must not take the other 41 with it
      });
    });
  }

  //How many texture slots a loaded glTF's materials declare but did not get. Read from the parser's
  //own record of which material came from which definition.
  var _SLOT_OF = [['pbrMetallicRoughness.baseColorTexture', 'map'], ['normalTexture', 'normalMap'],
                  ['occlusionTexture', 'aoMap'], ['emissiveTexture', 'emissiveMap'],
                  ['pbrMetallicRoughness.metallicRoughnessTexture', 'roughnessMap']];
  function _missingMaps(gltf){
    var parser = gltf && gltf.parser, json = parser && parser.json, assoc = parser && parser.associations;
    if(!json || !assoc || !gltf.scene) return 0;
    var lost = 0, seen = [];
    gltf.scene.traverse(function(o){
      if(!o.isMesh) return;
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
        if(!m || seen.indexOf(m) >= 0) return;
        seen.push(m);
        var a = assoc.get(m), def = a && json.materials && json.materials[a.materials];
        if(!def) return;
        _SLOT_OF.forEach(function(sl){
          var v = def, parts = sl[0].split('.');
          for(var i = 0; i < parts.length && v; i++) v = v[parts[i]];
          if(v && v.index != null && !m[sl[1]]) lost++;
        });
      });
    });
    return lost;
  }

  //--- load ORDER ------------------------------------------------------------------------------
  //WHICH ASSET MATTERS MOST RIGHT NOW? The old loader ran one serial chain in manifest order and
  //called sync() once at the end, so nothing appeared until everything had arrived and the frame
  //it did arrive in did all the work at once. Ordering the queue costs one pass over the
  //instances and decides what the first second of a world looks like.
  //
  //THE SCORE IS SCREEN COVERAGE, not distance, and it is the SAME function the LOD binner uses to
  //decide which level draws (ObjectInstancer.coverage). That is the whole trick: a distance sort
  //fetches the grass at your feet before the ridge line of oaks that fills a third of the screen,
  //because it has no idea how big anything is. Coverage knows, because the manifest already ships
  //each asset's bounding box — `size` has been written since the library first measured an
  //import, so this needs no new field in objects.json.
  //
  //Apparent height, not volume: it is what coverage takes, and it is what a viewer notices.
  function _priorityOf(asset, instances, camX, camZ){
    var h = asset && asset.size ? asset.size.y : 0;
    var scale = (asset && asset.config && asset.config.scale) || 1;
    var near = Infinity, maxS = 0;
    for(var i = 0; i < instances.length; i++){
      var inst = instances[i];
      var dx = inst.x - camX, dz = inst.z - camZ;
      var d2 = dx * dx + dz * dz;
      if(d2 < near) near = d2;
      var si = (inst.scale != null ? inst.scale : 1) * ((inst.scaleXYZ && inst.scaleXYZ[1]) || 1);
      if(si > maxS) maxS = si;
    }
    if(near === Infinity) return 0;
    //Horizontal distance only. The camera's height above an object is not known until the
    //terrain has been sampled, which is exactly the work this ordering exists to defer.
    var OI = ALand.runtime.ObjectInstancer;
    return OI && OI.coverage ? OI.coverage(h * scale * (maxS || 1), Math.sqrt(near), 1) : 0;
  }

  //Run `jobs` (functions returning promises) at most `limit` at a time, in the order given.
  //The shape TileStreamer.maxConcurrent already established for tiles: enough sockets busy to
  //saturate the link, few enough that the FIRST asset is not queued behind thirty others.
  function _pool(jobs, limit){
    var next = 0, active = 0;
    return new Promise(function(resolve){
      function pump(){
        if(next >= jobs.length && active === 0) return resolve();
        while(active < limit && next < jobs.length){
          active++;
          jobs[next++]().then(function(){ active--; pump(); },
                              function(){ active--; pump(); });
        }
      }
      pump();
    });
  }

  //Rough GPU cost of a loaded model: its geometry buffers plus its textures (compressed ones by
  //their mip data, the rest as RGBA8 with mips). Shared Materials-tab maps (`cache`) are left out:
  //they belong to the asset, not to one level, and are never evicted with it.
  function _sceneBytes(scene, cache){
    var bytes = 0, seenG = [], seenT = [], shared = [];
    if(cache) Object.keys(cache).forEach(function(n){ if(cache[n]) shared.push(cache[n]); });
    if(!scene) return 0;
    scene.traverse(function(o){
      if(!o.isMesh) return;
      var g = o.geometry;
      if(g && seenG.indexOf(g) < 0){
        seenG.push(g);
        Object.keys(g.attributes || {}).forEach(function(k){ var at = g.attributes[k]; if(at && at.array) bytes += at.array.byteLength; });
        if(g.index && g.index.array) bytes += g.index.array.byteLength;
      }
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
        if(!m) return;
        Object.keys(m).forEach(function(key){
          var t = m[key];
          if(!t || !t.isTexture || seenT.indexOf(t) >= 0 || shared.indexOf(t) >= 0) return;
          seenT.push(t);
          if(t.isCompressedTexture && t.mipmaps){
            t.mipmaps.forEach(function(mm){ if(mm && mm.data) bytes += mm.data.byteLength; });
          } else if(t.image && t.image.width){
            bytes += t.image.width * t.image.height * 4 * 4 / 3;
          }
        });
      });
    });
    return bytes;
  }
  //Free an evicted level's GPU resources: its geometry, materials and textures — except the
  //asset's shared Materials-tab maps, which the other levels are still drawing with.
  function _disposeScene(scene, texPromise){
    if(!scene) return;
    var go = function(cache){
      var shared = [];
      if(cache) Object.keys(cache).forEach(function(n){ if(cache[n]) shared.push(cache[n]); });
      scene.traverse(function(o){
        if(!o.isMesh) return;
        if(o.geometry && o.geometry.dispose) o.geometry.dispose();
        (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
          if(!m) return;
          Object.keys(m).forEach(function(key){
            var t = m[key];
            if(t && t.isTexture && shared.indexOf(t) < 0 && t.dispose) t.dispose();
          });
          if(m.dispose) m.dispose();
        });
      });
    };
    if(texPromise && texPromise.then) texPromise.then(go); else go(null);
  }

  ALand.runtime.ObjectScene = {

    MANIFEST: 'objects.json',

    //How the streamer behaves (see _render STREAMING). Live-editable before a world loads.
    //  budgetMB     loaded model memory (geometry + textures) above which unwanted levels go
    //  evictAfterS  how long a level must have gone unwanted before it may be dropped
    //  inflight     model downloads the streamer runs at once
    //  rangeReach, rangeMarginM   an asset with nothing within drawDistance × reach + margin waits
    //  tickMs       how often demand is read
    STREAM: { budgetMB: 1024, evictAfterS: 15, inflight: 3, rangeReach: 1.6, rangeMarginM: 50, tickMs: 300 },

    //For tests (tests/test-ktx2/check-objects-runtime.js): the GLB loader with its KTX2 setup and
    //its -fallback.glb retry, exactly as _render uses it.
    _loadGltf: _loadGltf,

    //WHAT IS LOADED RIGHT NOW, from the browser console on any compiled page:
    //  ALand.runtime.ObjectScene.stats()
    //→ { assets, levelsLoaded, bytes, deferred, inflight, models: { <id>: 'L0 L1 ·· L2' } } —
    //per model, which LOD levels are resident (L<k>), loading (…) or not (··), most detailed first.
    stats: function(director){
      var d = director || ALand.runtime.ObjectScene._lastDirector, s = d && d._objectStream;
      if(!s) return null;
      var out = s.stats();
      out.models = {};
      Object.keys(s.stream).forEach(function(id){
        out.models[id] = s.stream[id].state.map(function(st, k){
          return st === 'loaded' ? 'L' + k : st === 'loading' ? '…' : st === 'failed' ? '✗' : '··';
        }).join(' ');
      });
      Object.keys(s.deferred).forEach(function(id){ out.models[id] = 'waiting for the camera'; });
      return out;
    },
    _missingMaps: _missingMaps,

    //Pure, so the load ORDER can be driven from Node without a network or a GL context. These ARE
    //the functions the loader calls — the queue itself needs fetch and a director, the policy it
    //applies is this arithmetic.
    assetPriority: _priorityOf,
    pool: _pool,


    //Load and render. Resolves to a small report ({assets, instances, layers, missing}) so a
    //caller can log a census; never rejects.
    load: function(director, mapUrl){
      var self = this;
      if(!director || !ALand.runtime.ObjectInstancer){
        return Promise.resolve({assets: 0, instances: 0, layers: 0, missing: []});
      }
      var url = _siblingOf(mapUrl, self.MANIFEST);
      return fetch(url).then(function(r){
        //404 is the ordinary case for a world with no objects, or a build made before this
        //slice shipped. Not a warning.
        if(!r.ok) return null;
        return r.json();
      }, function(){ return null; }).then(function(doc){
        //`layers` OR `routes`: a world can be nothing but roads, and requiring placed
        //instances here would have skipped the render for it entirely.
        if(!doc || (!(doc.layers && doc.layers.length) && !(doc.routes && doc.routes.length))) {
          return {assets: 0, instances: 0, layers: 0, missing: []};
        }
        return self._render(director, mapUrl, doc);
      }).catch(function(err){
        console.warn('[a-land objects] scene load failed; continuing without objects', err);
        return {assets: 0, instances: 0, layers: 0, missing: []};
      });
    },

    _render: function(director, mapUrl, doc){
      //Only fetch assets something actually places. A project accumulates imports; a build
      //ships all of them (they are the asset library), but a 40 MB GLB nothing references is
      //40 MB of download for nothing.
      var used = {};
      var plan = [], total = 0;
      (doc.layers || []).forEach(function(l){
        if(l.visible === false) return;
        var insts = l.instances || [];
        if(!insts.length) return;
        for(var i = 0; i < insts.length; i++) if(insts[i] && insts[i].assetId) used[insts[i].assetId] = 1;
        plan.push({layerId: l.id, instances: insts});
        total += insts.length;
      });

      //Routes reference kit pieces out of the SAME asset table — a fence run and a
      //hand-placed fence post are the same GLB — so they join the download set here rather
      //than fetching a second time. RouteScene is optional: a build made before the paths
      //slice has no `routes` block, and an embedder loading a partial runtime still gets
      //its objects.
      var RS = ALand.runtime.RouteScene;
      var routes = (RS && doc.routes && doc.routes.length) ? doc.routes : null;
      if(routes) RS.assetIds(routes).forEach(function(id){ used[id] = 1; });

      var table = {};
      (doc.assets || []).forEach(function(a){ if(a && a.id) table[a.id] = a; });
      //Materials-tab maps that have a compiled .ktx2 beside them (Compile Land's size pass).
      var ktx2Names = {};
      (doc.ktx2Textures || []).forEach(function(n){ if(typeof n === 'string') ktx2Names[n] = true; });
      //Their content versions (Compile Land's applyVersions): name → hash of the file, and
      //name + '.ktx2' → of its .ktx2. A build without the table fetches them unversioned, as before.
      var texVer = doc.textureVersions || {};
      var texUrl = function(n){ return _siblingOf(mapUrl, 'objects/textures/' + n) + (texVer[n] ? '?b=' + texVer[n] : ''); };
      var texKtx2Url = function(n){ return _siblingOf(mapUrl, 'objects/textures/' + n + '.ktx2') + (texVer[n + '.ktx2'] ? '?b=' + texVer[n + '.ktx2'] : ''); };
      //Encrypted build (Compile Land's "Encrypt object files"): one key per asset, and one per
      //Materials-tab map ('tex:' + name, shared with its .ktx2). Absent → every file loads as before.
      var cryptoKeys = (doc.crypto && doc.crypto.keys) || null;
      var keyOf = function(id){ return (cryptoKeys && cryptoKeys[id]) || null; };
      var texKeyOf = cryptoKeys ? function(n){ return cryptoKeys['tex:' + n] || null; } : null;

      var ids = Object.keys(used), missing = [];
      var byId = {};
      var resolve = function(id){ return byId[id] || null; };

      //Grouped ONCE, and the same arrays are handed to every incremental sync below — that array
      //identity is how syncGroups tells an asset it has already built from one that changed.
      var groups = ALand.runtime.ObjectInstancer.groupByAsset(plan);

      //The instancer is created BEFORE anything downloads, not after everything has. Two reasons:
      //the director's tick drives tickLod off this property, so assigning it early is what lets
      //objects appear as they land rather than all at the end; and a draw distance set during
      //scene setup has something to land on (the constructor reads it off the director).
      var inst = director._objectInstancer;
      if(!inst){
        inst = new ALand.runtime.ObjectInstancer(director);
        director._objectInstancer = inst;
      }

      //Order by what the camera can see most of. Sampled once, from where the camera is when the
      //manifest arrives — re-sorting mid-flight would be chasing a camera that is also moving,
      //and the queue is only a few dozen entries deep.
      var camX = 0, camZ = 0;
      if(director.camera && director.camera.getWorldPosition && typeof THREE !== 'undefined'){
        var cp = new THREE.Vector3();
        director.camera.getWorldPosition(cp);
        camX = cp.x; camZ = cp.z;
      }
      ids.sort(function(a, b){
        return _priorityOf(table[b], groups[b] || [], camX, camZ) -
               _priorityOf(table[a], groups[a] || [], camX, camZ);
      });

      //--- STREAMING ---------------------------------------------------------------------------
      //An asset whose build shipped LOD levels (objects.json `lods`) is STREAMED: its coarsest
      //level loads first, and finer ones are fetched as the camera approaches (the instancer
      //measures what each level's instances want, with prefetch — ObjectInstancer._rebin `want`),
      //then dropped again under a memory budget once nobody near wants them. An asset with no LOD
      //levels loads its one model, as builds always have. Either kind whose nearest instance is
      //far beyond the draw distance waits until the camera comes within reach of it.
      var S = ALand.runtime.ObjectScene.STREAM;
      var now = function(){ return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); };
      var routeIds = {};
      if(routes) RS.assetIds(routes).forEach(function(id){ routeIds[id] = 1; });
      if(inst._maxDrawM == null && inst._resolveDrawDistance) inst._resolveDrawDistance();
      var reach = inst._maxDrawM > 0 ? inst._maxDrawM * S.rangeReach + S.rangeMarginM : Infinity;
      //Each asset's instance footprint (x, z pairs), for "how near is the nearest one" while it is
      //not loaded yet (and so has no instancer entry to measure with).
      var posOf = {};
      Object.keys(groups).forEach(function(id){
        var g = groups[id], xz = new Float32Array(g.length * 2);
        for(var i = 0; i < g.length; i++){ xz[i * 2] = +g[i].x || 0; xz[i * 2 + 1] = +g[i].z || 0; }
        posOf[id] = xz;
      });
      var nearestDist = function(id, cx, cz){
        if(routeIds[id]) return 0;          //a road's kit pieces: the route renders once, at load
        var xz = posOf[id];
        if(!xz || !xz.length) return 0;
        var best = Infinity;
        for(var i = 0; i < xz.length; i += 2){
          var dx = xz[i] - cx, dz = xz[i + 1] - cz, d2 = dx * dx + dz * dz;
          if(d2 < best) best = d2;
        }
        return Math.sqrt(best);
      };
      var stream = {};      //id → { a, urls[], fbs[], streamed, scenes[], state[], bytes[], lastWant[], tex }
      var stateOf = function(id){
        if(stream[id]) return stream[id];
        var a = table[id];
        var lods = (a && a.lods) || [];
        var urls = [a && a.url].concat(lods.map(function(l){ return (l && l.url) || null; }));
        var fbs = [a && a.fallback || null].concat(lods.map(function(l){ return (l && l.fallback) || null; }));
        var st = stream[id] = { a: a, urls: urls, fbs: fbs, streamed: urls.length > 1,
                                scenes: urls.map(function(){ return null; }), state: urls.map(function(){ return 'idle'; }),
                                bytes: urls.map(function(){ return 0; }), lastWant: urls.map(function(){ return 0; }), tex: null };
        return st;
      };
      //The level an asset starts with: its coarsest (a streamed one), or its full model (plain ones,
      //and road kit pieces, which RouteScene builds once from `scene` and must not get coarse).
      var coarsest = function(st){ for(var k = st.urls.length - 1; k >= 0; k--) if(st.urls[k]) return k; return 0; };
      //A streamed asset with an instance NEAR the opening camera starts at the level that instance
      //wants, not the coarsest: otherwise the curtain lifts on billboards standing at your feet and
      //the real trees only arrive afterwards, three files at a time, once _afterTick is hooked
      //(after this whole pool). Same coverage law as ObjectInstancer._coverage, from horizontal
      //distance and the asset's height at base scale — a deliberate under-estimate of the true
      //3D distance's error, erring towards the finer level. Far assets keep coarsest-first.
      var camK = 1 / (2 * Math.tan(((director.camera && director.camera.fov) || 80) * Math.PI / 360));
      var startLevel = function(id, st){
        var a = st.a, cfg = a && a.config;
        var OLs = ALand.runtime.ObjectLibrary;
        if(cfg && OLs && OLs.migrateLodScreens) OLs.migrateLodScreens(cfg);
        var h = ((a && a.size && a.size.y) || 0) * ((cfg && cfg.scale) || 1);
        var lc = (cfg && cfg.customLods) || [];
        var c = coarsest(st);
        if(!(h > 0)) return c;
        var cov = h * camK * 100 / Math.max(1, nearestDist(id, camX, camZ));
        var lvl = 0;
        for(var t = 1; t < st.urls.length; t++){
          var e = lc[t - 1] || {};
          var scr = (e.screen > 0) ? e.screen : (OLs && OLs.lodScreenDefault ? OLs.lodScreenDefault(t - 1) : 0);
          if(st.urls[t] && cov <= scr) lvl = t; else break;
        }
        return lvl;
      };
      var firstLevel = function(id){
        var st = stateOf(id);
        return (!st.streamed || routeIds[id]) ? 0 : startLevel(id, st);
      };
      var finest = function(st){ for(var k = 0; k < st.scenes.length; k++) if(st.scenes[k]) return st.scenes[k]; return null; };
      //The Materials-tab maps, fetched once per streamed asset and shared by every level.
      var texReady = function(st){
        var OL = ALand.runtime.ObjectLibrary;
        if(st.tex) return st.tex;
        if(!OL || !OL.hasMaterialConfig || !OL.hasMaterialConfig(st.a && st.a.config) || !OL.loadMaterialTextures){
          return (st.tex = Promise.resolve(null));
        }
        return (st.tex = new Promise(function(res){
          OL.loadMaterialTextures(OL.materialTextureNames(st.a.config), texUrl,
                                  {ktx2: ktx2Names, ktx2Loader: _ktx2Loader(director), ktx2Url: texKtx2Url, keyFor: texKeyOf}, res);
        }));
      };
      //`inflight` counts every model download (stats); `streaming` only the streamer's own. The
      //streamer gates on ITS count: gated on the shared one, the 4-wide startup pool held it at
      //4 ≥ STREAM.inflight for the whole load, so no coarser level could be fetched until every
      //asset's first file had landed — minutes on a big world, with every far instance standing
      //in at its nearest-instance level (LOD0). Now that the instancer refuses finer stand-ins
      //(ObjectInstancer _nearestDrawn), far instances WAIT for these fetches, so they must start
      //from the first frame.
      var inflight = 0, streaming = 0;

      //One level of one asset. Resolves true when it landed.
      var loadLevel = function(id, k){
        var st = stateOf(id), a = st.a;
        if(!a || !st.urls[k]){ st.state[k] = 'failed'; return Promise.resolve(false); }
        st.state[k] = 'loading';
        inflight++;
        var url = _siblingOf(mapUrl, st.urls[k]), fb = st.fbs[k] ? _siblingOf(mapUrl, st.fbs[k]) : null;
        return (st.streamed ? texReady(st) : Promise.resolve(null)).then(function(cache){
          return _loadGltf(url, director, fb, keyOf(id)).then(function(gltf){ return {gltf: gltf, cache: cache}; });
        }).then(function(r){
          inflight--;
          var gltf = r.gltf;
          if(!gltf){ st.state[k] = 'failed'; return false; }
          var OLp = ALand.runtime.ObjectLibrary;
          if(!st.streamed){
            //The shape ObjectInstancer._entryFor expects from a library asset: a parsed `.scene`
            //plus the `.config` that decides up-axis, ground conform, wind, cutout and LOD. Carried
            //through the build verbatim so a placed object looks the same in a dist page as it did
            //in the editor.
            var rec0 = {id: id, name: a.name || id, scene: gltf.scene, config: a.config || {}, size: a.size || null,
                        //Its animation clips: an instance whose record carries `anim` plays one
                        //(ObjectInstancer "animated instances"). Only level 0 — the clone source.
                        _clips: (gltf.animations && gltf.animations.length) ? gltf.animations : null};
            //Finish the model exactly as the editor does on load (PBR coercion, dead maps,
            //multi-material split, cutout). Skipping this is what turned unlit or texture-broken
            //assets solid black in a build while the editor showed them fine.
            if(OLp && OLp.prepareLoadedScene) OLp.prepareLoadedScene(rec0, true);
            //The Materials tab's hand-assigned maps and overrides, BEFORE the instancer sees the
            //asset: it clones and adopts these materials, so applying afterwards would miss them.
            var applied = (OLp && OLp.applyMaterialConfigFrom && OLp.hasMaterialConfig(rec0.config))
              ? new Promise(function(res){
                  OLp.applyMaterialConfigFrom(rec0, texUrl, res,
                                              {ktx2: ktx2Names, ktx2Loader: _ktx2Loader(director), ktx2Url: texKtx2Url, keyFor: texKeyOf});
                })
              : Promise.resolve();
            return applied.then(function(){
              st.scenes[0] = gltf.scene; st.state[0] = 'loaded'; st.bytes[0] = _sceneBytes(gltf.scene, null);
              byId[id] = rec0;
              loadCollider(id);
              //SYNC ON EVERY ARRIVAL, not once at the end. This is what turns a single frozen
              //frame into objects appearing nearest-and-largest first. It is affordable because
              //syncGroups skips assets it has already built — see the identity check there; without
              //that this would rebuild the whole world once per asset.
              if(groups[id]) inst.syncGroups(groups, resolve);
              return true;
            });
          }
          //A streamed level: finished on its own (ObjectLibrary.finishStreamedLevel, with the level's
          //Materials-tab record resolved at compile), then slotted into the live entry.
          var rec = byId[id];
          if(!rec){
            rec = byId[id] = {id: id, name: a.name || id, scene: null, config: a.config || {}, size: a.size || null,
                              _streaming: true, _levelScenes: st.scenes, _lodScenes: [], _bounds: a.bounds || null};
          }
          if(OLp && OLp.finishStreamedLevel){
            OLp.finishStreamedLevel(rec, gltf.scene, a.levelMaterials ? a.levelMaterials[k] : null, r.cache);
          }
          st.scenes[k] = gltf.scene;
          st.state[k] = 'loaded';
          st.bytes[k] = _sceneBytes(gltf.scene, r.cache);
          st.lastWant[k] = now();
          rec._lodScenes = st.scenes.slice(1);
          rec.scene = finest(st);
          if(!inst.setLevelScene(id, k)){
            loadCollider(id);
            if(groups[id]) inst.syncGroups(groups, resolve);
          }
          return true;
        }, function(){ inflight--; st.state[k] = 'failed'; return false; });
      };
      //The uploaded collision mesh, when there is one. Not awaited: colliders fall back to the
      //measured box until it lands, and the render shouldn't wait on physics.
      var loadCollider = function(id){
        var a = table[id], rec = byId[id];
        if(!a || !a.collider || !rec || rec._colliderLoading) return;
        rec._colliderLoading = true;
        _loadGltf(_siblingOf(mapUrl, a.collider), director, null, keyOf(id)).then(function(cg){
          if(cg && cg.scene){ rec._colliderScene = cg.scene; rec._colliderPersisted = true; }
        });
      };

      //Within reach at load: fetched now, in priority order (below). The rest wait for the camera.
      var deferred = {};
      ids = ids.filter(function(id){
        if(!table[id] || !table[id].url){ missing.push(id); return false; }
        if(nearestDist(id, camX, camZ) <= reach) return true;
        deferred[id] = true;
        return false;
      });

      //THE STREAMER. Runs off the instancer's tick (after each re-bin has measured demand), a few
      //times a second: wakes deferred assets the camera has come within reach of, fetches the
      //levels instances want (nearest first; a want that has gone stale is simply not re-queued,
      //which is the cancellation), and evicts levels no one has wanted for a while once the
      //loaded total passes the budget. Never the coarsest level of anything, never a road's model.
      var lastTick = 0;
      var tick = function(camPos){
        var t = now();
        if(t - lastTick < S.tickMs || !camPos) return;
        lastTick = t;
        var queue = [];
        var ahead = inst._ahead;
        Object.keys(deferred).forEach(function(id){
          var d = nearestDist(id, camPos.x, camPos.z);
          if(ahead) d = Math.min(d, nearestDist(id, ahead.x, ahead.z));     //flying toward it
          if(d <= reach) queue.push({id: id, k: firstLevel(id), d: d, wake: true});
        });
        Object.keys(stream).forEach(function(id){
          var st = stream[id], e = inst._byAsset && inst._byAsset[id];
          if(!st.streamed || !e || !e._want) return;
          for(var k = 0; k < st.urls.length; k++){
            var w = e._want[k];
            if(!(w < Infinity)) continue;
            if(st.state[k] === 'loaded') st.lastWant[k] = t;
            else if(st.state[k] === 'idle' && st.urls[k]) queue.push({id: id, k: k, d: w});
          }
        });
        queue.sort(function(p, q){ return p.d - q.d; });
        while(streaming < S.inflight && queue.length){
          var job = queue.shift();
          if(job.wake){ if(!deferred[job.id]) continue; delete deferred[job.id]; }
          if(stateOf(job.id).state[job.k] !== 'idle') continue;
          streaming++;
          loadLevel(job.id, job.k).then(function(){ streaming--; }, function(){ streaming--; });
        }
        evict(t);
      };
      var evict = function(t){
        var total = 0, cands = [];
        Object.keys(stream).forEach(function(id){
          var st = stream[id], c = coarsest(st), nLoaded = 0;
          for(var j = 0; j < st.state.length; j++) if(st.state[j] === 'loaded') nLoaded++;
          for(var k = 0; k < st.scenes.length; k++){
            if(st.state[k] !== 'loaded') continue;
            total += st.bytes[k];
            //Never an asset's LAST loaded level: a near asset starts at a fine level (startLevel),
            //so the coarsest is not guaranteed to be the one standing in.
            if(st.streamed && k !== c && nLoaded > 1 && !(routeIds[id] && k === 0) && t - st.lastWant[k] > S.evictAfterS * 1000){
              cands.push({id: id, k: k, at: st.lastWant[k], bytes: st.bytes[k]});
            }
          }
        });
        var budget = S.budgetMB * 1048576;
        if(total <= budget) return;
        cands.sort(function(p, q){ return p.at - q.at; });
        for(var i = 0; i < cands.length && total > budget; i++){
          var c = cands[i], st = stream[c.id], rec = byId[c.id], sc = st.scenes[c.k];
          //Re-count: an earlier pass of this loop may have taken the asset's other level.
          var left = 0;
          for(var j2 = 0; j2 < st.state.length; j2++) if(st.state[j2] === 'loaded') left++;
          if(left <= 1) continue;
          inst.dropLevel(c.id, c.k);
          st.scenes[c.k] = null; st.state[c.k] = 'idle'; st.bytes[c.k] = 0;
          if(rec){ rec._lodScenes = st.scenes.slice(1); rec.scene = finest(st); }
          _disposeScene(sc, st.tex);
          total -= c.bytes;
        }
      };
      //For tests and the console: what is loaded, wanted and spent. ObjectScene.stats() reads it.
      ALand.runtime.ObjectScene._lastDirector = director;
      director._objectStream = {
        stream: stream, deferred: deferred, config: S,
        tick: tick,
        //Borrow a model that is still waiting for the camera: load its coarsest file, hand the scene
        //to `use(scene)`, and free it again (use(null) when it cannot load). It stays `deferred` and
        //never counts against the budget: opening Credits must not load the far side of the world.
        configOf: function(id){ return (table[id] && table[id].config) || null; },
        peek: function(id, use){
          var a = table[id], lods = (a && a.lods) || [], k = 0;
          if(!a || !a.url){ use(null); return; }
          for(var i = lods.length; i > 0 && !k; i--) if(lods[i - 1] && lods[i - 1].url) k = i;
          var src = k ? lods[k - 1] : a;
          _loadGltf(_siblingOf(mapUrl, src.url), director, src.fallback ? _siblingOf(mapUrl, src.fallback) : null, keyOf(id))
            .then(function(gltf){
              if(!gltf) return null;
              var OLp = ALand.runtime.ObjectLibrary;
              var rec = {id: id, name: a.name || id, scene: gltf.scene, config: a.config || {}, size: a.size || null};
              if(!OLp) return gltf.scene;
              var mapped = OLp.hasMaterialConfig && OLp.hasMaterialConfig(rec.config);
              var texOpts = {ktx2: ktx2Names, ktx2Loader: _ktx2Loader(director), ktx2Url: texKtx2Url, keyFor: texKeyOf};
              //Finished the way loadLevel finishes it, so the picture wears its Materials-tab maps.
              return new Promise(function(res){
                var done = function(){ res(gltf.scene); };
                if(k && OLp.finishStreamedLevel){
                  var finish = function(cache){
                    OLp.finishStreamedLevel(rec, gltf.scene, a.levelMaterials ? a.levelMaterials[k] : null, cache);
                    done();
                  };
                  if(mapped && OLp.loadMaterialTextures) OLp.loadMaterialTextures(OLp.materialTextureNames(rec.config), texUrl, texOpts, finish);
                  else finish(null);
                  return;
                }
                if(OLp.prepareLoadedScene) OLp.prepareLoadedScene(rec, true);
                if(mapped && OLp.applyMaterialConfigFrom) OLp.applyMaterialConfigFrom(rec, texUrl, done, texOpts);
                else done();
              });
            }).then(function(scene){
              try { use(scene || null); } finally { if(scene) _disposeScene(scene, null); }
            })['catch'](function(err){ console.warn('[a-land objects] peek ' + id, err); use(null); });
        },
        stats: function(){
          var out = {assets: 0, levelsLoaded: 0, bytes: 0, deferred: Object.keys(deferred).length, inflight: inflight, streaming: streaming};
          Object.keys(stream).forEach(function(id){
            var st = stream[id]; out.assets++;
            for(var k = 0; k < st.state.length; k++) if(st.state[k] === 'loaded'){ out.levelsLoaded++; out.bytes += st.bytes[k]; }
          });
          return out;
        }
      };

      var jobs = ids.map(function(id){
        return function(){
          return loadLevel(id, firstLevel(id)).then(function(ok){ if(!ok) missing.push(id); });
        };
      });

      //STREAM FROM THE FIRST FRAME, not after the whole pool. The tick only touches assets that
      //already have an instancer entry (`e._want`), so an asset streams its finer levels as soon
      //as its first one is built — waiting for the slowest of ~100 assets is what left a world
      //showing billboards for the better part of a minute (the curtain gives up at 30 s).
      inst._afterTick = tick;
      return _pool(jobs, 4).then(function(){
        //A last reconciling pass. Every asset that resolved has already been built by its own
        //arrival; this one exists to DROP the entries of assets that turned out to be missing,
        //which the incremental syncs could not distinguish from "still downloading".
        inst.syncGroups(groups, resolve);
        var nStreamed = Object.keys(stream).filter(function(id){ return stream[id].streamed; }).length;
        var report = {assets: Object.keys(byId).length, instances: total,
                      layers: plan.length, missing: missing,
                      streamed: nStreamed, deferred: Object.keys(deferred).length};
        console.info('[a-land] objects: ' + report.instances + ' instances across ' +
                     report.layers + ' layer(s), ' + report.assets + ' asset(s)' +
                     (nStreamed ? ', ' + nStreamed + ' streaming LOD levels' : '') +
                     (report.deferred ? ', ' + report.deferred + ' waiting until the camera is near' : '') +
                     (missing.length ? ' — ' + missing.length + ' UNRESOLVED: ' +
                                       missing.join(', ') : ''));
        //After the assets, because a route's kit pieces are among them. Routes are pure
        //geometry — no per-frame work — so this is the last thing the objects load does. It
        //waits on the material library internally, hence the extra hop.
        if(!routes) return report;
        return RS.render(director, routes, function(id){ return byId[id] || null; }, doc.junctions || null)
          .then(function(rr){
            report.routes = rr;
            console.info('[a-land] routes: ' + rr.routes + ' route(s), ' +
                         rr.strips + ' textured strip(s), ' + rr.kitPieces + ' kit piece(s)');
            return report;
          });
      });
    }
  };
})();
