//compile.js — "Compile Land": bake the authored project into a self-contained, PURE-STATIC
//`dist/` folder you can drop on any dumb file host (NeoCities, a GitHub Pages branch, an S3
//bucket) and open.
//
//WHAT dist/ IS. A PRODUCT, not a save file. The project folder stays the authoring truth and
//is never touched; dist/ is a copy with everything a viewer needs and nothing it does not.
//That distinction decides most of the design questions below, and the biggest one is what we
//REFUSE to ship: layers.json, the op log. It is the authoring history — every erase, every
//undone stroke, every intermediate transform — it grows unboundedly, it is usually the
//largest file in the project, and shipping it would force the runtime to load the whole
//layers stack and REPLAY it just to reach a state the compiler already knows. So the
//compiler folds instead: lights.json carries resolved light records, map.json carries the
//baked tile sources. The build knows answers, not history.
//
//PURE STATIC, WHICH IS A REAL CONSTRAINT. There is no server at the far end: no directory
//listing, no range logic, no fallbacks. Two consequences run through everything here:
//  · Every optional tile pyramid must be enumerated from the `wrote` index its exporter
//    wrote, never by probing. TileStreamer negative-caches a 404 PERMANENTLY (its `failed`
//    set is cleared only by an explicit clearFailed), so one over-stated manifest entry
//    poisons that tile for the whole session.
//  · Every URL in the shipped map.json must be project-relative. An absolute path works on
//    the dev server and breaks the moment the build is served from a subdirectory.
//
//WHY THE BROWSER DOES THE COPYING. There is no new server endpoint here on purpose — the
//dev server's write-file is the only thing we need, and it already mkdirs recursively. The
//honest cost: each copied file is a fetch plus a base64 POST, and a large world runs to
//thousands of files. That is why this is a job pool with a progress ledger and a resume
//cursor rather than a promise chain, and why anything the editor already holds in memory is
//written directly instead of round-tripping through disk. A server-side copy-tree endpoint
//would collapse the whole thing into one fs.cp; that is the obvious optimisation the day a
//build gets big enough to hurt, and nothing here would have to change but _copy().

(function(){
  var B = window.ALandEditor = window.ALandEditor || {};

  var CONCURRENCY = 6;          //parallel copies; the dev server is local, this is plenty
  var LEDGER_EVERY = 200;       //files between dist.json ledger writes (resume granularity)

  //--- the runtime a dist build loads ------------------------------------------------------
  //Deliberately NOT derived from examples/hello-world/index.html at build time: that file is
  //a dev harness that loads from ../../src and carries diagnostics we do not ship. It is also
  //deliberately NOT src/python/make-combined.py's list, which is stale (it predates
  //WaterReader, NavmeshRuntime and movement.js). This is the shipped set, and it is ordered.
  //
  //NOT here, on purpose: LightBake.js and LightTileExport.js (bake-time tools — dist consumes
  //their product), the whole tools/ and layers/ authoring stack, and every *Bake/*Solve.
  var RUNTIME_JS = [
    'ALand.js',
    //The loading curtain. Needs nothing but the ALand namespace, and index.html mounts it at
    //the top of <body>, so it goes first.
    'runtime/components/aland-loader.js',
    'core/version.js', 'core/schema.js', 'core/tile-math.js', 'core/mip-generator.js',
    //NOT optional, however editor-ish the name sounds. TerrainDirector's CONSTRUCTOR does
    //`new ALand.core.WorldAuthority()` with no guard, so leaving this out threw
    //"ALand.core.WorldAuthority is not a constructor" before a single tile streamed — every
    //dist build was dead on arrival, and nothing here noticed because the compiler only
    //copies files and never loads them. check-compile now resolves this list against itself.
    'core/world-authority.js',
    'core/material-extensions.js', 'core/acoustics.js', 'core/movement.js', 'core/lights.js',
    'core/csm.js',
    //core/wind-field.js is pure ES5 with no THREE — it is what decides the gust field, and
    //the CPU consumers (audio gates, physics) read it directly. runtime/shading/
    //wind-shaders.js is GENERATED from src/glsl/wind/wind.glsl, exactly like shaders.js,
    //and must ship for the same reason: without it ObjectMaterial's vertex hook finds no
    //library and grass silently never moves in a build that looked fine in the editor.
    'core/wind-field.js', 'core/plant-skeleton.js',
    //The world's own sun. Without this a compiled build had NO LIGHT IN IT — the template
    //below declares `defaultLightsEnabled: false` and authored no light entity, so every dist
    //build rendered black unless a sibling sky happened to be mounted over it by hand.
    //land-terrain.js builds the sun from map.json's `sun` block through this.
    'core/sun-cycle.js',
    'runtime/shading/shaders.js', 'runtime/shading/wind-shaders.js',
    'runtime/shading/WindBendField.js', 'runtime/shading/FieldAtlas.js', 'runtime/shading/TerrainMaterial.js',
    'runtime/shading/MaterialLibrary.js', 'runtime/shading/MaterialKTX2.js', 'runtime/shading/ObjectMaterial.js',
    //Must follow TerrainMaterial — it reads ENV_CUBE_SIZE at load to size its equirect.
    'runtime/shading/SkyPhotometry.js',
    'runtime/shading/SkyEnvironment.js',
    'runtime/terrain/TerrainSunCSM.js',
    //The terrain's own sun shadow, REBUILT ON THE CLIENT. These three were bake-time-only
    //until now, because the atlas shipped as a 55.6 MB PNG — larger than the height pyramid
    //it is derived from, re-fetched on every load. Shipping the four small modules that
    //recompute it from height tiles costs a few KB and saves all of that. Order matters only
    //in that HorizonRuntime uses the other three; all four must precede TerrainDirector,
    //which calls HorizonRuntime.build from adoptExportedLighting.
    'runtime/terrain/BakeInputAssembler.js', 'runtime/terrain/HorizonBake.js',
    'runtime/terrain/HorizonShadow.js', 'runtime/terrain/HorizonRuntime.js',
    'runtime/geometry/CDLODPatch.js',
    'runtime/streaming/HeightmapDecoder.js', 'runtime/streaming/SplatmapDecoder.js',
    //TileTextureArray must precede TileCache: the cache is the LAYER ALLOCATOR over it, and
    //a build that shipped the cache without it would give every tile layer -1, leaving the
    //terrain sampling a layer nothing ever wrote — flat fallback colour, silently.
    'runtime/streaming/TileTextureArray.js',
    'runtime/streaming/TileCache.js', 'runtime/streaming/TileStreamer.js',
    'runtime/streaming/PngDecode.js', 'runtime/streaming/WaterReader.js',
    'runtime/streaming/LightReader.js',
    'runtime/terrain/NavmeshTileExport.js', 'runtime/terrain/NavmeshQueryCore.js',
    'runtime/terrain/ImpressionField.js',
    'runtime/director/NavmeshRuntime.js', 'runtime/director/TerrainDirector.js',
    //Placed objects. ObjectLibrary is here for its STATICS only — occlusionOf and alphaOf,
    //which ObjectInstancer calls to decide whether a canopy casts a solid shadow or a
    //leaf-shaped one; the constructor (thumbnails, import) never runs in a build. Shipping
    //the file rather than copying two functions keeps ONE definition of what foliage is, so
    //the live shadow can never disagree with what the light bake traced.
    //meshopt-decoder defines the global MeshoptDecoder that ALand.runtime.gltfLoader (in
    //ObjectLibrary) hands every GLTFLoader: without it an EXT_meshopt_compression GLB fails to load.
    'vendor/meshopt-decoder.js',
    //Decrypts the object files of a build made with "Encrypt object files" (Project Properties).
    //ObjectLibrary (Materials-tab maps) and ObjectScene (models) call it; it does nothing otherwise.
    'runtime/objects/AssetCrypto.js',
    'runtime/objects/ObjectLibrary.js', 'runtime/objects/ObjectInstancer.js',
    'runtime/objects/ObjectColliders.js', 'runtime/objects/ObjectPhysics.js',
    //Buoyant objects ride a-water's sea. The instancer builds ObjectFloat lazily on its first
    //tick and it idles unless the PAGE has loaded a-water (ARestlessOcean + its `buoyant`
    //component) — a build never bundles a sibling, so these two cost nothing on a page without one.
    'core/buoyancy.js', 'core/hull-section.js', 'runtime/objects/ObjectWaterMask.js',
    'runtime/objects/ObjectFloat.js',
    //Must follow both: it constructs the instancer and reads the library's asset shape.
    'runtime/objects/ObjectScene.js',
    //The Credits sheet's little pictures, drawn from the models and textures already loaded.
    'runtime/objects/AssetIcons.js',
    //WIND YOU CAN HEAR. land-terrain's _windSources answered an empty list in every build,
    //because the three files it needs were never shipped: the scan (instancer + painted
    //ground + gorge walls → candidates), the voice ladder (near / cluster / ground), and the
    //creak. echo-engine turns the list into sound; the page loads echo itself. WindEnv reads
    //the baked wind environment (wind-env.bin) so a build need not decode the splat or walk
    //every instance to know what is blowing where.
    'core/wind-voices.js', 'core/wind-creak.js',
    'runtime/terrain/WindEnv.js', 'runtime/objects/WindSourceScan.js',
    //WATER YOU CAN HEAR: the baked moving-water cells + falls (water-env.bin) and the voice
    //ladder that bins them. echo's WaterLayer plays the list; the page loads echo itself.
    'runtime/terrain/WaterEnv.js', 'core/water-voices.js', 'core/shore-voices.js',
    //ROADS. The route runtime, bake-time-only by accident rather than by decision: a
    //route's paint and its carved bed are ordinary texture/terrain ops and bake into the tile
    //pyramids, but its MESH — bent kit pieces and the curve-following texture strip — was only
    //ever drawn live by the editor, so every build showed road-coloured ground with nothing on
    //it. A build calls PathSolve for frameAt and unpackSolve ONLY — never solve(), see
    //packSolve's header for why that would sink every road — but core/curve.js rides along
    //anyway: it is 4 KB, it is PathSolve's densifier, and a shipped file with an unshipped
    //dependency is exactly the class of hole check-compile's symbol resolver exists to catch.
    //RouteScene must follow ObjectScene, which drives it.
    'core/curve.js', 'runtime/terrain/PathSolve.js', 'runtime/terrain/PathNav.js', 'runtime/terrain/PathJunction.js',
    'runtime/objects/RouteMeshBuilder.js',
    'runtime/objects/RouteScene.js',
    //The LIVE half of the placed lights. lights.json was already being copied into every
    //build and read by nobody — the only thing that turns those records into THREE lights
    //was never shipped, so a world's lamps did not exist in a dist build. Every record in it
    //is there precisely BECAUSE the bake decided it must stay live (core/lights.bakeRole);
    //the ones the bake owns are listed separately under `bakedAway` and must never be built.
    //rect-area-lights carries the LTC tables a panel light needs; without it LightInstancer
    //warns and falls back to a PointLight stand-in.
    'vendor/rect-area-lights.js', 'runtime/objects/LightInstancer.js',
    //Lights a visitor carries (land-terrain's addDynamicLight): a fixed pool, lent out.
    'runtime/objects/DynamicLights.js',
    'runtime/components/land-terrain.js', 'runtime/components/aland-fly-controls.js',
    //A seat for a visiting avatar (a browser extension or a page script brings one). Only the
    //DOM contract lives here; a-land ships and links no avatar code.
    'runtime/components/aland-avatar-slot.js',
    'runtime/primitives/a-land-terrain.js',
    'runtime/primitives/a-avatar-slot.js'
  ];

  //COPIED INTO lib/, NEVER SCRIPT-TAGGED. A worker is fetched by URL and given its own
  //global scope; adding it to RUNTIME_JS would run its `onmessage` wiring on the page (where
  //`importScripts` does not even exist) and, worse, would make the omission invisible — a
  //missing worker file only fails when someone flies far enough to need a shadow. It lives
  //beside the modules it imports precisely so its RELATIVE importScripts resolve the same in
  //lib/ as in /src/js/, so this list must mirror RUNTIME_JS's directory layout, not flatten it.
  var RUNTIME_COPY = [
    'runtime/terrain/horizon-worker.js',
    //The physics engine: an ES module ObjectPhysics import()s on first use, by a path relative
    //to its own script — so it must land at lib/vendor/ beside it, and must never be tagged.
    'vendor/rapier3d-compat.mjs', 'vendor/rapier3d-compat.LICENSE',
    //The Basis Universal transcoder: MaterialKTX2 loads it into a worker, by a path relative to its
    //own script, when map.json carries baked KTX2 terrain textures (bakeMaterialArrays).
    'vendor/basis_transcoder.js', 'vendor/basis_transcoder.wasm', 'vendor/basis_transcoder.LICENSE',
    //Every build carries the bundled code's licenses (V-HACD's BSD-3 asks for its notice in the
    //documentation of any binary redistribution — it rides inside the Rapier wasm above).
    'vendor/THIRD_PARTY_NOTICES.md'
  ];

  //--- map.json for a shipped build ---------------------------------------------------------
  //Composes over cleanMapJson (which strips runtime `_` bookkeeping and is the SAVE path —
  //left alone deliberately, so the two cannot drift into each other).
  //The project-relative path of the loading screen's preview image, or null for none (the
  //screen is then black with the project name). Set in Project Properties.
  function loadingImage(){
    return B.loadingImage ? B.loadingImage() : null;
  }

  //--- terms + credits ---------------------------------------------------------------------
  //The credit lines for what a build SHIPS: every object, sound and cookie in the library
  //sidecars (compile copies the whole library, placed or not) and every terrain material.
  //Each carries its own `credit: {authors[], url, license}`, set in its Configure pane (older
  //credits have one `author` string).
  //
  //Grouped by WHO and WHERE, not by asset: one asset pack split into forty trees is one line
  //naming forty trees, not forty lines. An asset with neither an author nor a source has
  //nothing to credit and is left out ("my own work" with no name, typically).
  //
  //`previews` is what the loader draws beside the names: [{kind, name, id | url}]. Models go by id
  //and materials by name (the loader pictures them from the loaded world); a cookie or sound is its
  //shipped file, relative to map.json, which applyVersions re-points once the copies are done.
  B.creditsFor = function(sidecars, mapJson){
    var groups = [], byKey = {};
    function add(kind, name, c, ref){
      if(!c || typeof c !== 'object') return;
      var authors = (Array.isArray(c.authors) ? c.authors : [c.author])
        .map(function(a){ return String(a || '').trim(); }).filter(Boolean);
      var url = String(c.url || '').trim();
      if(!authors.length && !url) return;
      if(url && !/^https?:\/\//i.test(url)) url = '';   //a link a visitor can follow, or none
      var license = String(c.license || '').trim();
      var key = authors.join('\u0001') + '\u0000' + url + '\u0000' + license;
      var g = byKey[key];
      if(!g){ g = byKey[key] = {authors: authors, url: url, license: license, kinds: [], items: [], previews: []}; groups.push(g); }
      if(g.kinds.indexOf(kind) < 0) g.kinds.push(kind);
      if(name && g.items.indexOf(name) < 0) g.items.push(name);
      if(ref) g.previews.push(Object.assign({kind: kind, name: name || ''}, ref));
    }
    ['objects', 'sounds', 'cookies'].forEach(function(k){
      ((sidecars && sidecars[k] && sidecars[k].assets) || []).forEach(function(a){
        if(!a) return;
        var ref = k === 'objects' ? (a.id ? {id: a.id} : null) : (a.file ? {url: k + '/' + a.file} : null);
        add(k, a.name, a.config && a.config.credit, ref);
      });
    });
    ((mapJson && mapJson.materials) || []).forEach(function(m){ if(m) add('materials', m.name, m.credit, m.name ? {} : null); });
    return groups.map(function(g){
      var out = {items: g.items, kinds: g.kinds};
      if(g.authors.length) out.authors = g.authors;
      if(g.url) out.url = g.url;
      if(g.license) out.license = g.license;
      if(g.previews.length) out.previews = g.previews;
      return out;
    });
  };

  //The avatar system a world's seat (runtime/components/aland-avatar-slot.js) is built and tested
  //against, for the loading screen's optional badge. Bump it with the contract.
  var AVATAR_SUPPORT = 'supports a-loveable-avatar v0.1.0';

  //The projects a world is made with: a name and where its source lives, nothing more (each repo
  //carries its own licence and contributors). a-loveable-avatar joins when the badge is on.
  var BUILT_WITH = [
    {name: 'a-faraway-land', url: 'https://github.com/Dante83/a-faraway-land'},
    {name: 'a-water', url: 'https://github.com/Dante83/a-water'},
    {name: 'echo-engine', url: 'https://github.com/Dante83/echo-engine'},
    {name: 'A-Starry-Sky', url: 'https://github.com/Dante83/A-Starry-Sky'}
  ];
  var BUILT_WITH_AVATAR = {name: 'a-loveable-avatar', url: 'https://github.com/Dante83/a-loveable-avatar'};

  //What the loading screen says besides the name and image:
  //{ terms?, agree?, credits?, builtWith?, avatarBadge? }.
  function legalPresentation(credits){
    var L = B.legal ? B.legal() : {};
    var p = {};
    if(B.visitors && B.visitors().badge) p.avatarBadge = AVATAR_SUPPORT;
    if(L.terms){ p.terms = L.terms; if(L.agree) p.agree = true; }
    if(L.credits){
      //Hand-written lines go after the asset credits, in the order they were typed.
      var extra = (L.extra || []).map(function(r){
        var line = {items: r.what ? [r.what] : [], kinds: ['extra']};
        if(r.author) line.author = r.author;
        if(r.url && /^https?:\/\//i.test(r.url)) line.url = r.url;
        return line;
      }).filter(function(l){ return l.items.length || l.author; });
      var all = (credits || []).concat(extra);
      if(all.length) p.credits = all;
      p.builtWith = BUILT_WITH.concat(p.avatarBadge ? [BUILT_WITH_AVATAR] : []);
    }
    return p;
  }

  B.distMapJson = function(mapJson, buildId, credits){
    var m = B.cleanMapJson(mapJson);
    //What a page shows while this world loads. index.html is told directly; this is for a host
    //page (peaceful-island) that loads dist/map.json and mounts its own loader.
    var cover = loadingImage();
    m.presentation = {name: (B._manifest && B._manifest.name) || B.projectId || 'world'};
    if(cover) m.presentation.loadingImage = cover + (buildId ? '?b=' + buildId : '');
    var legal = legalPresentation(credits);
    Object.keys(legal).forEach(function(k){ m.presentation[k] = legal[k]; });
    (m.materials || []).forEach(function(mat){
      //`thumb` is a full base64 PNG per material, inlined into a file that is fetched and
      //parsed before a single tile can stream. It exists for the editor's material picker
      //and means nothing to a viewer. Easily the single biggest win in this function.
      delete mat.thumb;
      delete mat.folder;                    //editor-only grouping
    });
    //Cache-busting rides the source URL templates. _urlForTile does a plain string replace
    //and TileStreamer keys by tileId rather than URL, so a query suffix passes through
    //untouched — and a rebuild that rewrites tiles in place still invalidates cleanly.
    if(buildId && m.sources){
      Object.keys(m.sources).forEach(function(k){
        var s = m.sources[k];
        if(s && typeof s.url === 'string' && s.url.indexOf('?') < 0) s.url += '?b=' + buildId;
      });
    }
    return m;
  };

  //--- a bounded-concurrency job pool --------------------------------------------------------
  //Not the sequential .then chain the tile exporters use. That idiom is right for hundreds of
  //tiles computed in-process; a copy of tens of thousands of files over HTTP would take hours
  //at one in flight. Rejections are captured per job rather than thrown, so one unreadable
  //file cannot abandon a twenty-minute build.
  //EACH JOB GETS ITS OWN SCOPE, VIA A FUNCTION PARAMETER. This used to read
  //`while(...){ var job = jobs[i++]; ... .then(function(){ return fn(job); }) }`, and `var` is
  //function-scoped, not block-scoped: the while loop spins n times SYNCHRONOUSLY (nothing
  //awaits inside it), reassigning the one shared `job` binding, and every .then callback runs
  //afterwards as a microtask — so all n of them saw jobs[n-1] and jobs[0..n-2] were never
  //copied at all.
  //
  //That silently dropped exactly CONCURRENCY-1 = 5 files from EVERY phase of every build, and
  //nothing caught it: the n duplicate copies all succeeded, so `failed` stayed empty, `done`
  //still reached jobs.length, and the ledger reported a complete build with missing: 0. It
  //surfaced as a world whose first few tiles 404'd and whose first material had no textures.
  //Only the FIRST batch was affected — after that, completions call next() one at a time, so
  //the loop body ran once per call and the shared binding happened to be correct.
  function pool(jobs, n, fn, onDone){
    return new Promise(function(resolve){
      var i = 0, active = 0, done = 0, failed = [];
      if(!jobs.length) return resolve({done: 0, failed: failed});
      function start(job){
        active++;
        Promise.resolve()
          .then(function(){ return fn(job); })
          .then(function(){ }, function(e){ failed.push({job: job, error: String(e)}); })
          .then(function(){
            active--; done++;
            if(onDone) onDone(done, jobs.length);
            if(done === jobs.length) resolve({done: done, failed: failed});
            else next();
          });
      }
      function next(){
        while(active < n && i < jobs.length) start(jobs[i++]);
      }
      next();
    });
  }

  //--- file plumbing -------------------------------------------------------------------------
  function distPath(rel){ return B.projectPath('dist/' + rel); }

  //CONTENT VERSIONS. Every file a build ships is versioned by its own bytes — `?b=<sha1, 12 hex>`
  //on its URL — instead of by the build id. A build id changes every URL on every compile, so a
  //returning visitor re-downloaded the whole world after a one-tile edit; and the files that had
  //no version at all (models, object textures, material images) could be served stale after an
  //edit. `fileVersions` maps a dist-relative path to its hash as it is written; applyVersions (at
  //the end of the compile) rewrites the manifests from it. A path with no hash (no WebCrypto, a
  //server too old to report one) keeps the build id, which is the old, safe behaviour.
  var fileVersions = {};
  function hex(buf){
    var b = new Uint8Array(buf), s = '';
    for(var i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  }
  function sha12(buf){
    var c = (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null;
    if(!c) return Promise.resolve(null);
    return c.digest('SHA-1', buf).then(function(d){ return hex(d).slice(0, 12); }, function(){ return null; });
  }
  function noteBlob(dest, blob){
    if(!blob || !blob.arrayBuffer) return Promise.resolve();
    return blob.arrayBuffer().then(sha12).then(function(h){ if(h) fileVersions[dest] = h; }, function(){});
  }

  //Copy one project-relative file into dist/. fetch → base64 → POST. `optional` files that
  //404 are simply absent from the build rather than an error (a material with no height map).
  function copyFile(rel, optional){
    return fetch(B.projectUrl(rel)).then(function(r){
      if(!r.ok){
        if(optional) return false;
        throw new Error(rel + ' → HTTP ' + r.status);
      }
      return r.blob().then(function(blob){
        return noteBlob(rel, blob).then(function(){ return writeBlob(distPath(rel), blob); });
      }).then(function(){ return true; });
    });
  }

  //Raw-bytes POST when the editor has it (save.js's postBlob → write-raw): a big GLB as
  //base64-in-JSON overflows Firefox's string limit ("allocation size overflow"). Falls back
  //to the base64 route for a server that predates write-raw.
  function writeBlob(dest, blob){
    if(B._postBlob) return B._postBlob(dest, blob);
    return blobToBase64(blob).then(function(b64){ return B._postFile(dest, b64); });
  }

  //Copy a repo file (the runtime JS) into dist/lib/.
  //Raw bytes like every other big file: the physics engine alone is 4.3 MB.
  function copyRuntime(rel){
    return fetch('/src/js/' + rel).then(function(r){
      if(!r.ok) throw new Error('src/js/' + rel + ' → HTTP ' + r.status);
      return r.blob();
    }).then(function(blob){
      return noteBlob('lib/' + rel, blob).then(function(){ return writeBlob(distPath('lib/' + rel), blob); });
    });
  }

  function blobToBase64(blob){
    return new Promise(function(resolve, reject){
      var fr = new FileReader();
      fr.onload = function(){ resolve(String(fr.result).split(',')[1] || ''); };
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
  }

  //--- planning ------------------------------------------------------------------------------
  //Build the complete file list WITHOUT touching the disk. Everything here is derivable from
  //--- what a build actually USES ---------------------------------------------------------------
  //The libraries hold everything ever imported; the world references a fraction. Shipping the
  //rest bloats the upload and lists credits for work nobody will meet. So the build ships only
  //what something points at:
  //  objects  placed instances and road kits (objectScene.assets — already filtered by use)
  //  sounds   every `assetId` in the frozen soundscape.json (emitters, ecotope pools, bed
  //           playlists). Its `textures[]` are descriptors OF clips, not uses of them.
  //  cookies  every `cookieId` in lights.json (a spot light's projected pattern)
  //Terrain materials are not pruned: which of them a splat tile uses is a per-texel question.
  function collectKey(node, key, out, skip){
    if(!node || typeof node !== 'object') return out;
    if(Array.isArray(node)){ for(var i = 0; i < node.length; i++) collectKey(node[i], key, out, skip); return out; }
    for(var k in node){
      if(!Object.prototype.hasOwnProperty.call(node, k) || k === skip) continue;
      if(k === key && node[k] != null) out[node[k]] = 1;
      else collectKey(node[k], key, out, skip);
    }
    return out;
  }

  //The sidecars a build SHIPS: the same shapes with unused library entries dropped, plus a
  //report of what was kept and left out (recorded in dist.json and shown after the compile).
  function shippedSidecars(sidecars, objectScene, lights){
    var useObj = {}, report = {};
    ((objectScene && objectScene.assets) || []).forEach(function(a){ useObj[a.id] = 1; });
    var useSnd = collectKey(sidecars.soundscape, 'assetId', {}, 'textures');
    var useCk = collectKey(lights, 'cookieId', {});
    var uses = {objects: useObj, sounds: useSnd, cookies: useCk};
    var out = {soundscape: sidecars.soundscape};
    ['objects', 'sounds', 'cookies'].forEach(function(k){
      var src = sidecars[k], inc = [], exc = [];
      if(!src){ out[k] = src; report[k] = {included: inc, excluded: exc}; return; }
      var kept = (src.assets || []).filter(function(a){
        if(!a) return false;
        var yes = !!uses[k][a.id];
        (yes ? inc : exc).push(a.name || a.id);
        return yes;
      });
      out[k] = Object.assign({}, src, {assets: kept});
      report[k] = {included: inc, excluded: exc};
    });
    //The shipped soundscape.json lists only the clips something plays, and only their descriptors.
    var ss = sidecars.soundscape;
    if(ss){
      out.soundscape = Object.assign({}, ss);
      if(Array.isArray(ss.assets)) out.soundscape.assets = ss.assets.filter(function(a){ return a && useSnd[a.id]; });
      if(Array.isArray(ss.textures)) out.soundscape.textures = ss.textures.filter(function(t){ return t && useSnd[t.assetId]; });
    }
    out.report = report;
    return out;
  }

  //Remove, from the dist asset folders, whatever this build does not ship (dev server only; an
  //older server without the endpoint just leaves the leftovers, and says so).
  //What each prunable dist folder keeps: [folder, [top-level names to keep]].
  function pruneJobs(shipped){
    var top = function(rel){ return String(rel).split('/')[0]; };
    var objKeep = (shipped.objects && shipped.objects.assets || []).map(function(a){ return a.id; });
    //⚠ objects/textures/ IS NOT AN ASSET FOLDER, and the prune deletes every top-level entry it is
    //not told to keep — recursively. Without this the Materials-tab maps were copied into the
    //build and then deleted by this very pass at the end of the same compile, so every build
    //404'd on them (white barrel, untextured pier pilings) while the copy reported success.
    var OL = ALand.runtime && ALand.runtime.ObjectLibrary;
    if(OL && OL.materialTextureNames && (shipped.objects && shipped.objects.assets || []).some(function(a){
      return OL.materialTextureNames(a.config).length > 0;
    })) objKeep.push('textures');
    return [
      ['objects', objKeep],
      ['sounds', (shipped.sounds && shipped.sounds.assets || []).filter(function(a){ return a.file; }).map(function(a){ return top(a.file); })],
      ['cookies', (shipped.cookies && shipped.cookies.assets || []).filter(function(a){ return a.file; }).map(function(a){ return top(a.file); })],
      ['soundscape-textures', ((shipped.soundscape && shipped.soundscape.textures) || []).filter(function(t){ return t.url; })
        .map(function(t){ return String(t.url).split('/').pop(); })]
    ];
  }
  B._pruneJobs = pruneJobs;

  function pruneDist(shipped){
    var jobs = pruneJobs(shipped);
    var removed = {};
    return jobs.reduce(function(chain, j){
      return chain.then(function(){
        return fetch('/editor-api/prune-dist', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({root: B.projectWriteRoot || 'projects', path: distPath(j[0]), keep: j[1]})
        }).then(function(r){
          if(!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        }).then(function(d){ if(d.removed && d.removed.length) removed[j[0]] = d.removed.length; },
        function(err){
          console.warn('[a-faraway-land compile] could not tidy dist/' + j[0] + ' (restart the dev server to enable it): ' + err.message);
        });
      });
    }, Promise.resolve()).then(function(){ return removed; });
  }

  //map.json and the sidecar manifests the editor already has, which is the whole point: a
  //planning phase that probed for files would be slower than the copy and would burn 404s.
  function planFiles(mapJson, sidecars){
    var phases = [];

    //Dense pyramids have no `wrote` index because they have no omissions — every tile in the
    //enumeration exists by construction. A 404 on one of these is a genuine error.
    var DENSE = {height: 1, splat: 1, splat2: 1, splatIdx: 1, splatIdx2: 1};
    var srcs = mapJson.sources || {};
    Object.keys(srcs).forEach(function(name){
      var s = srcs[name];
      if(!s || !s.url || s.url.indexOf('{lod}') < 0) return;
      var files = [];
      var size = mapJson.bounds.size;
      if(DENSE[name]){
        for(var lod = 0; lod <= s.maxLod; lod++){
          var span = s.tileSize * Math.pow(2, lod);
          var nx = Math.max(1, Math.ceil(size[0] / span));
          var ny = Math.max(1, Math.ceil(size[1] / span));
          for(var y = 0; y < ny; y++) for(var x = 0; x < nx; x++){
            files.push(tileRel(s.url, lod, x, y));
          }
        }
      } else {
        //Sparse: the exporter's own index is the ONLY safe enumeration.
        var idx = indexFor(name, mapJson);
        if(!idx) return;
        Object.keys(idx).forEach(function(lod){
          idx[lod].forEach(function(xy){ files.push(tileRel(s.url, lod, xy[0], xy[1])); });
        });
      }
      if(files.length) phases.push({name: 'tiles/' + name, files: files, dense: !!DENSE[name]});
    });

    //Materials: whichever texture slots each material actually declares. Emissive too: the
    //shipped map.json names it, so leaving the file behind made a build log a failed load
    //and lose the glow.
    var mats = [];
    (mapJson.materials || []).forEach(function(m){
      ['albedo', 'normal', 'orm', 'height', 'emissive'].forEach(function(slot){
        if(typeof m[slot] === 'string' && m[slot] && m[slot].indexOf('data:') !== 0) mats.push(m[slot]);
      });
    });
    if(mats.length) phases.push({name: 'materials', files: dedupe(mats), dense: true});

    //Assets named by the sidecar manifests. Objects move to the folder-per-asset layout that
    //the LOD slice will need (dist only — authoring keeps the flat objects/<id>.glb), so
    //`lods[0]` becomes real data instead of the dead one-entry stub it is today.
    var objs = [], remap = {}, optim = {};
    ((sidecars.objects && sidecars.objects.assets) || []).forEach(function(a){
      if(!a || !a.file) return;
      var from = 'objects/' + a.file, to = 'objects/' + a.id + '/lod0.glb';
      var tmode = textureMode(a.config);
      var glbOpt = {kind: 'glb', opts: tmode === 'off' ? {ktx2: false} : {ktx2Mode: tmode}};
      objs.push(from); remap[from] = to;
      optim[from] = glbOpt;
      //ITS LOD LEVELS. The editor saves each attached level as objects/<id>-lod<k>.glb (save.js);
      //builds never shipped them, so every object drew its full-detail mesh at every distance.
      //They land beside lod0 as objects/<id>/lod<k>.glb, through the same size pass, and
      //objects.json lists them (objectSceneJson `lods`) for ObjectScene to stream.
      ((a.config && a.config.customLods) || []).forEach(function(e, i){
        if(!e || !e.file) return;
        var lf = 'objects/' + e.file;
        objs.push(lf); remap[lf] = 'objects/' + a.id + '/lod' + (i + 1) + '.glb'; optim[lf] = glbOpt;
      });
      //The uploaded collision mesh rides beside it: the runtime's colliders read it.
      var cf = a.config && a.config.collider === 'mesh' && a.config.colliderFile;
      if(cf){ objs.push('objects/' + cf); remap['objects/' + cf] = 'objects/' + a.id + '/collider.glb'; }
      //The Materials tab's hand-assigned maps. They live as loose files beside the GLBs, NOT
      //inside them, and the compiled runtime applies them from here (ObjectLibrary.
      //applyMaterialConfigFrom). Left behind, every such asset rendered its bare base colour —
      //solid white — or, with its ORM routing gone, chrome: solid black. Same path in dist.
      var OL = ALand.runtime && ALand.runtime.ObjectLibrary;
      if(OL && OL.materialTextureNames){
        //...and through the size pass, which bakes an opaque map's .ktx2 beside it (copying the
        //original unchanged). Its codec follows what it is used for: a normal map as one, colour
        //(albedo, emissive) as sRGB, a surface map as linear data; a mix gets no .ktx2.
        var chans = OL.materialTextureChannels ? OL.materialTextureChannels(a.config) : {};
        OL.materialTextureNames(a.config).forEach(function(n){
          var rel = 'objects/textures/' + n;
          objs.push(rel);
          optim[rel] = {kind: 'texture', opts: tmode === 'off' ? {map: null, ktx2: false}
                                                             : {map: ktx2CodecFor(chans[n] || []), ktx2Mode: tmode}};
        });
      }
    });
    if(objs.length) phases.push({name: 'objects', files: dedupe(objs), remap: remap, optimize: optim, dense: true});

    //Lossless clips (WAV/FLAC) ship as Ogg Opus: same name, new extension. The remap is read
    //back after the copy (soundscape.json's urls follow it), and an optimize that is not
    //available falls back to copying the original under its OWN name — see the copy loop.
    var snds = [], sremap = {}, soptim = {};
    ((sidecars.sounds && sidecars.sounds.assets) || []).forEach(function(a){
      if(!a || !a.file) return;
      var rel = 'sounds/' + a.file;
      snds.push(rel); soptim[rel] = 'sound';
      if(/\.(wav|flac|aiff?)$/i.test(rel)) sremap[rel] = rel.replace(/\.[^./]+$/, '.ogg');
    });
    if(snds.length) phases.push({name: 'sounds', files: snds, remap: sremap, optimize: soptim, keepNameOnFallback: true, dense: true});

    //The loading screen's preview image (Project Properties ▸ Loading image). Same path in dist/.
    var cover = loadingImage();
    if(cover) phases.push({name: 'loading', files: [cover], dense: true});

    var cks = [];
    ((sidecars.cookies && sidecars.cookies.assets) || []).forEach(function(c){
      if(c && c.file) cks.push('cookies/' + c.file);
    });
    if(cks.length) phases.push({name: 'cookies', files: cks, dense: true});

    //Painted ambient-bed regions ship as PNG TILES, enumerated from the index their exporter
    //wrote — soundscape.json's `masks.layers[].partial` is the authority on which tiles exist
    //(`full`/`empty` tiles are flags and have no file). Omit these and the manifest still
    //lists every bed — they just sample a region that isn't there and are silent, with
    //nothing on screen to explain why. Dense, for exactly that reason.
    var mk = (sidecars.soundscape && sidecars.soundscape.masks) || null;
    if(mk && mk.layers){
      var tpl = mk.url || 'soundscape-masks/{maskId}/{x}_{y}.png';
      var gw = (mk.grid && mk.grid[0]) || 1, mtiles = [];
      mk.layers.forEach(function(L){
        (L.partial || []).forEach(function(idx){
          mtiles.push(tpl.replace('{maskId}', L.maskId)
                         .replace('{x}', idx % gw).replace('{y}', Math.floor(idx / gw)));
        });
      });
      if(mtiles.length) phases.push({name: 'soundscape-masks', files: mtiles, dense: true});
    }

    //Endless-audio descriptors (grain tables / texture statistics), enumerated from the
    //manifest's own `textures[]`. Omit them and every synthesised track degrades to plain
    //looping — audible, but not broken, so this is NOT dense.
    var tex = (sidecars.soundscape && sidecars.soundscape.textures) || null;
    if(tex && tex.length){
      phases.push({ name: 'soundscape-textures',
                    files: tex.map(function(t){ return t.url; }).filter(Boolean),
                    dense: false });
    }

    //Loose sidecars — only the ones a RUNTIME reads. objects.json/sounds.json/cookies.json
    //are authoring manifests; soundscape.json is the frozen product echo-engine loads.
    //
    //horizon.png IS NOT HERE ANY MORE. The terrain's sun self-shadow used to ship as a
    //55.6 MB atlas — the largest file in a build, bigger than the height pyramid it is
    //derived from, and re-fetched every load. It is now recomputed on the client from height
    //tiles (runtime/terrain/HorizonRuntime.js) and `lighting.horizon` in map.json is a
    //descriptor, not a file. ⚠ A dist directory built before this change still has a stale
    //horizon.png sitting in it; nothing reads it.
    //wind-env.bin is the baked wind environment (⌘B); wind-recipes.json is a world's OWN
    //tuned recipes from the wind-breaker bench, merged over echo's defaults. Both optional.
    var loose = ['soundscape-probes.bin', 'navmesh.json',
                 'navmesh-surfaces.bin', 'lighting-probes.bin', 'lighting-objects.json', 'lighting-sky.bin', 'lights.json',
                 'wind-env.bin', 'wind-recipes.json', 'water-env.bin'];
    phases.push({name: 'sidecars', files: loose, optional: true, dense: false});

    phases.push({name: 'lib', files: RUNTIME_JS.concat(RUNTIME_COPY), runtime: true, dense: true});
    return phases;
  }

  //The `wrote`-style index for a sparse source, wherever its exporter parked it.
  //Which KTX2 codec settings a Materials-tab map takes, from the channels it serves (see
  //bake-ktx2.mjs MAP_SETTINGS). null: used both as colour and as data, or as a normal map and
  //something else — it ships without a .ktx2.
  //The Texture compression level a texture ships at: the asset's own override (its Configure pane,
  //config.textureCompression), else the project's (Project Properties, B.textureCompression).
  //'off' | 'small' | 'balanced' | 'quality'; editor/ui/texture-compression.jsx says what each trades.
  function textureMode(cfg){
    var modes = B.TEXTURE_COMPRESSION || ['off', 'small', 'balanced', 'quality'];
    var own = cfg && cfg.textureCompression;
    if(modes.indexOf(own) >= 0) return own;
    return B.textureCompression ? B.textureCompression() : 'balanced';
  }
  B._textureMode = textureMode;

  function ktx2CodecFor(chans){
    var has = function(c){ return chans.indexOf(c) >= 0; };
    var colour = has('albedo') || has('emissive'), data = has('orm');
    if(has('normal')) return chans.length === 1 ? 'normal' : null;
    if(colour && data) return null;
    return colour ? 'albedo' : data ? 'orm' : null;
  }

  function indexFor(name, mapJson){
    if(name === 'waterLevel' || name === 'waterFlow' || name === 'waterClass'){
      return (mapJson.simulation && mapJson.simulation.wetTiles) || null;
    }
    if(name === 'light' || name === 'lightGI'){
      return (mapJson.lighting && mapJson.lighting.tiles && mapJson.lighting.tiles.wrote) || null;
    }
    if(name === 'navmesh'){
      //navmesh.json owns its index; the compiler is handed it as a sidecar.
      return (B._distNavIndex || null);
    }
    return null;
  }

  function tileRel(url, lod, x, y){
    return url.replace('{lod}', lod).replace('{x}', x).replace('{y}', y).split('?')[0];
  }
  function dedupe(a){
    var seen = {}, out = [];
    a.forEach(function(v){ if(!seen[v]){ seen[v] = 1; out.push(v); } });
    return out;
  }

  function loadJson(rel){
    return fetch(B.projectUrl(rel)).then(function(r){ return r.ok ? r.json() : null; })
      ['catch'](function(){ return null; });
  }

  //--- index.html ------------------------------------------------------------------------------
  //--- objects: the placed instances, FOLDED ----------------------------------------------
  //
  //The same trade lights.json makes, for the same reason (see this file's header): the build
  //ships ANSWERS, not history. An objects layer's truth is its op log — place / erase / xform
  /// path, replayed in order — and shipping that would drag layers.json, the whole compositor
  //and a replay into every viewer just to arrive at a list the compiler is already holding.
  //So fold here, once, and write the result.
  //
  //Folded with the REAL ObjectCompositor rather than by reading layer.objects.instances,
  //which is only a cache the fold leaves behind: a layer edited and not yet re-folded would
  //export a stale list, and the failure mode ("the build has last week's trees") is one
  //nobody would think to look for.
  //
  //Reads the LIVE layer stack, not layers.json on disk. The bake prelude flushes map.json but
  //nothing flushes the layer store, so disk can be a save behind — and objects are the one
  //subsystem with no baked tiles to fall back on, so a stale read here loses real work.
  //Is a layer visible the way the editor draws it: its own eye on AND every folder above it
  //visible? Checking the eye alone shipped layers inside a hidden folder that the editor hid.
  function effVisible(l){
    var LBP = B._layerBridge, st = B.layers && B.layers._stack;
    if(l.visible === false) return false;
    return !(LBP && LBP._ancestorsVisible && st) || LBP._ancestorsVisible(st, l);
  }

  function objectSceneJson(sidecars){
    var store = B.layers;
    var C = ALand.runtime && ALand.runtime.layers && ALand.runtime.layers.ObjectCompositor;
    if(!store || !C) return null;

    //THE LIVE LAYER OBJECTS, via getState() — not serialize(). Both hand back "the layers",
    //which is the trap: serializeLayer turns each opLog into a BARE ARRAY, and fold() wants
    //the live OpLog with `.ops`. Feeding it the serialized shape threw "can't access property
    //length, ops is undefined" on the first real compile. fold() now takes either, but this
    //should still read the live objects: fold caches its result onto the layer it was given,
    //and caching onto a throwaway copy is work thrown away.
    var st = store.getState ? store.getState() : null;
    var layers = (st && st.layers) || (store.serialize ? store.serialize().layers : []) || [];
    var out = [], used = {}, total = 0;
    layers.forEach(function(l){
      if(!l || l.kind !== 'objects') return;
      var insts = C.fold(l) || [];
      if(!insts.length) return;
      for(var i = 0; i < insts.length; i++){
        if(insts[i] && insts[i].assetId) used[insts[i].assetId] = 1;
      }
      total += insts.length;
      //`visible` rides along rather than filtering here: a hidden layer is an authoring
      //state, and a viewer that wants to reveal it should not need a recompile. Hidden means
      //what the editor shows: its own eye OR any folder above it (effVisible).
      out.push({id: l.id, name: l.name || '', visible: effVisible(l), instances: insts});
    });

    var routes = routeRecords(layers, used);
    //WHERE THE ROADS MEET, resolved once here and shipped as the answer — the same rule as
    //each route's packed solve. It could be re-derived in the viewer (a junction is a pure
    //function of the solves plus the joins), but that would mean shipping every route's
    //control points and join records just to recompute what the compiler already has, and
    //giving the build its own chance to disagree with what was on screen.
    var junctions = B._routeJunctions ? B._routeJunctions() : [];
    if(routes.length && junctions.length){
      //Only junctions every arm of which actually shipped: a junction with an arm on a route
      //that failed to solve would cap a hole.
      var shipped = {};
      for(var ri = 0; ri < routes.length; ri++) shipped[routes[ri].pathId] = 1;
      junctions = junctions.filter(function(jn){
        for(var a = 0; a < jn.arms.length; a++) if(!shipped[jn.arms[a].pathId]) return false;
        return true;
      });
    } else junctions = [];
    if(!total && !routes.length) return null;

    //Only assets something places. The build ships every imported GLB (they are the library),
    //but the manifest names only what is referenced, so the runtime downloads only those.
    var assets = [];
    ((sidecars.objects && sidecars.objects.assets) || []).forEach(function(a){
      if(!a || !a.id || !used[a.id]) return;
      //The dist layout, not the authoring one — planFiles remaps objects/<id>.glb to
      //objects/<id>/lod0.glb on the way in, and this must name where the file LANDED.
      //A build has no folders: bake the folder's Collision rule into the config of every asset
      //that follows it, so a phantom folder stays phantom at runtime.
      var cfgOut = a.config || {};
      var own = cfgOut.collides;
      if(own !== 'auto' && own !== 'solid' && own !== 'phantom' && cfgOut.collider !== 'none' && a.folder){
        var fr = (((sidecars.objects && sidecars.objects.folders) || []).filter(function(f){ return f.id === a.folder; })[0] || {}).collision;
        if(fr === 'solid' || fr === 'phantom'){ cfgOut = Object.assign({}, cfgOut); cfgOut.collides = fr; }
      }
      var rec = {id: a.id, name: a.name || a.id, url: 'objects/' + a.id + '/lod0.glb',
                 config: cfgOut, size: a.size || null};
      //LOD levels the build ships (planFiles copies them), index-aligned with config.customLods so
      //each keeps its switch threshold. A level whose file was never saved stays a null hole.
      var lodCfg = (a.config && a.config.customLods) || [];
      if(lodCfg.some(function(e){ return e && e.file; })){
        rec.lods = lodCfg.map(function(e, i){ return (e && e.file) ? {url: 'objects/' + a.id + '/lod' + (i + 1) + '.glb'} : null; });
        //Streamed assets load coarse first, so what needs level 0 is measured here, where it is
        //loaded: its bounds (instances must not hop when level 0 lands late) and every level's
        //resolved Materials-tab record (resolution reads the other levels' scenes).
        var live = (B.objects && B.objects.getAsset) ? B.objects.getAsset(a.id) : null;
        var OI = ALand.runtime && ALand.runtime.ObjectInstancer, OLb = ALand.runtime && ALand.runtime.ObjectLibrary;
        if(live && live.scene && OI && OI.sceneBounds){
          var bd = OI.sceneBounds(live.scene, a.config), r4 = function(v){ return Math.round(v * 1e4) / 1e4; };
          rec.bounds = {minY: r4(bd.minY), spanXZ: r4(bd.spanXZ), spanY: r4(bd.spanY)};
        }
        if(live && OLb && OLb.resolvedMaterialConfig && OLb.hasMaterialConfig(a.config)){
          rec.levelMaterials = [0].concat(rec.lods.map(function(_, i){ return i + 1; }))
            .map(function(L){ return OLb.resolvedMaterialConfig(live, L); });
        }
      }
      if(a.config && a.config.collider === 'mesh' && a.config.colliderFile) rec.collider = 'objects/' + a.id + '/collider.glb';
      assets.push(rec);
    });

    return {
      version: 1,
      //Distinguishes this from the AUTHORING objects.json (an asset library with no
      //placements), which has the same filename and a different shape and never ships.
      kind: 'aland-objects-scene',
      assets: assets, layers: out, routes: routes, junctions: junctions,
      counts: {layers: out.length, instances: total, assets: assets.length, routes: routes.length,
               junctions: junctions.length}
    };
  }

  //--- routes: the solved roadbeds, FOLDED ---------------------------------------------------
  //
  //A road is two halves that ship through completely different doors. Its paint is filed as a
  //texture-layer op and its cut as a terrain op, so both bake into the splat/height pyramids
  //and arrive in a build automatically — which is exactly why the bug read as "the terrain
  //texture is there, the mesh isn't". The mesh half had no exporter at all.
  //
  //WHAT GOES IN THE FILE: per route, the packed SOLVE and the resolved kit PLACEMENTS. Not the
  //control points, not the kit. Both omissions are load-bearing:
  //  · The solve, because a build must not re-derive it. solve() measures a roadbed against
  //    the ground it is handed, and a build's terrain is ALREADY carved to that roadbed — the
  //    editor only gets away with re-solving because it subtracts the route's own carve delta
  //    first (layer-bridge's _routeGroundSampler), and that delta is an authoring asset a
  //    build has no copy of. Re-solving in the viewer would sink every road a little further
  //    each time and could re-classify a bridge over a gully the carve has since filled.
  //  · The placements, because resolving them needs the path KITS (an authoring library, in
  //    the authoring objects.json we never ship) plus a re-run of the seeded kit walk. The
  //    compiler is already holding the answer; ANSWERS, NOT HISTORY, same as everywhere else
  //    in this file.
  //
  //Reads the same live solve cache the EDITOR renders from (_ensureRouteSolve), so what ships
  //is the geometry that was on screen when you hit Compile — to the millimetre packSolve
  //rounds to — rather than a second derivation of it that could disagree.
  function routeRecords(layers, used){
    var C = ALand.runtime && ALand.runtime.layers && ALand.runtime.layers.ObjectCompositor;
    var PS = ALand.runtime && ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(!C || !PS || !PS.packSolve || !B._ensureRouteSolve) return [];
    var out = [];
    layers.forEach(function(l){
      if(!l || l.kind !== 'paths') return;
      //fold() returns INSTANCES; the route defs it recovers are cached on the layer's own
      //placement payload (layer.paths.paths — see ObjectCompositor's tail). Old saves may
      //carry baked instances on their path ops; those deliberately reach no renderer, in a
      //build exactly as in the editor.
      C.fold(l);
      var defs = (l.paths && l.paths.paths) || {};
      Object.keys(defs).forEach(function(pid){
        var def = defs[pid];
        if(!def || !def.points || def.points.length < 2) return;
        var e = B._ensureRouteSolve(def);
        if(!e || !e.solve) return;
        var places = B._routePlacements ? (B._routePlacements(def, e) || []) : [];
        for(var i = 0; i < places.length; i++){
          if(places[i] && places[i].assetId) used[places[i].assetId] = 1;
        }
        //EDGE BLEND: a build has no live ground at load, so ship the ground across the kit's
        //flanks — the falloff band either side, +-0.2 m — sampled off the same lod-0 authoring
        //surface the editor blended against. Only for routes that asked for it.
        var edgeGround = null, pp = def.params || {};
        var RMB = ALand.runtime.RouteMeshBuilder;
        if(pp.edgeBlend && RMB && RMB.edgeProfile && B._routeKitWidth && B.ground0At && places.length){
          var half = B._routeKitWidth(pp) / 2;
          var fall = pp.edgeBlendM > 0 ? pp.edgeBlendM : RMB.EDGE_BLEND_DEFAULT_M;
          if(half > 0){
            var offs = [], o, lo = Math.max(0, half - fall - 0.2), hi = half + 0.2;
            for(o = lo; o <= hi + 1e-6; o += 0.2) offs.push(+o.toFixed(2));
            offs = offs.map(function(v){ return -v; }).reverse().concat(offs);
            edgeGround = RMB.edgeProfile(e.solve, offs, function(x, z){ return B.ground0At(x, z, NaN); });
          }
        }
        out.push({
          pathId: pid, layerId: l.id,
          edgeGround: edgeGround,
          //Hidden rides along flagged (own eye or a hidden folder), matching the objects layers above.
          visible: effVisible(l),
          //params carries materialId (which strip texture), widthM, sinkM — everything the
          //builder reads that is not in the solve.
          params: def.params || {},
          solve: PS.packSolve(e.solve),
          placements: places
        });
      });
    });
    return out;
  }

  //The LOD ladder, sized to the world rather than to the test world. lodForDistance returns
  //lodBands.length when it SATURATES, and a node in that saturating ring gets no stage-2
  //morph band at all — it renders permanently collapsed onto its parent's grid and pops when
  //you finally walk into a real band. So the last band has to sit beyond the far corner: keep
  //doubling from the component's own 20 m first band until it clears the world diagonal.
  function lodBandsFor(sizeX, sizeZ){
    var diag = Math.sqrt(sizeX * sizeX + sizeZ * sizeZ);
    var bands = [], d = 20;
    while(bands.length < 16){ bands.push(d); if(d >= diag) break; d *= 2; }
    return bands;
  }

  //Where to stand when the build opens. `0 120 0` was the world CORNER — outside the terrain
  //on every world, looking at the horizon. Put the camera over the middle instead, above the
  //highest ground rather than above the storage envelope: bounds.relief is measured, while
  //verticalRange on a stock world is [-200, 4000] and would park the camera 4 km up (which
  //also saturates the LOD ladder through the director's altitude term, so the whole world
  //would arrive at its coarsest lod). 10% of the world's short side over the highest ridge,
  //pitched down 40°, is the editor's own default framing — a known-good view of a 4 km world.
  function spawnFor(mapJson){
    var b = (mapJson && mapJson.bounds) || {};
    var size = (b.size && b.size.length === 2) ? b.size : [1024, 1024];
    //NOT ALand.core.reliefRange here: its fallback is the encoding, which is exactly the
    //number this is avoiding. A world with no light bake has no measured relief, and the
    //honest fallback is the scaffold's flat elevation.
    var top = (Array.isArray(b.relief) && isFinite(b.relief[1])) ? b.relief[1] : (+b.baseHeight || 0);
    var up = Math.min(600, Math.max(30, 0.10 * Math.min(size[0], size[1])));
    return { x: +(size[0] / 2).toFixed(1), y: +(top + up).toFixed(1), z: +(size[1] / 2).toFixed(1),
             size: size };
  }

  //`buildId` rides the script URLs for the same reason distMapJson puts it on the tile URLs:
  //without it the runtime has NO VERSION IN ITS URL, so a rebuilt lib/ can be served from
  //cache indefinitely and the build silently runs yesterday's code against today's tiles.
  //That asymmetry cost a debugging session — tiles refreshed, the runtime did not, and the
  //symptom was "the fix didn't work" followed later by "it fixed itself".
  //`verOf(rel)` (optional): a file's content version (see fileVersions); the build id stands in for
  //any file without one.
  function indexHtml(name, features, mapJson, buildId, credits, verOf){
    var q = buildId ? '?b=' + encodeURIComponent(buildId) : '';
    var vq = function(rel){ var v = verOf && verOf(rel); return v ? '?b=' + v : q; };
    var cover = loadingImage();
    var args = {title: name, image: cover ? './' + cover + vq(cover) : ''};
    var legal = legalPresentation(credits);
    Object.keys(legal).forEach(function(k){ args[k] = legal[k]; });
    //JSON inside an inline <script>: `</` would close the tag, U+2028/9 are line breaks to an
    //older parser. Escape both and any project name (or terms text) is safe here.
    var mountArgs = JSON.stringify(args)
      .replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    var tags = RUNTIME_JS.map(function(f){ return '    <script src="./lib/' + f + vq('lib/' + f) + '"></script>'; }).join('\n');
    var s = spawnFor(mapJson);
    var bands = lodBandsFor(s.size[0], s.size[1]).join(', ');
    return [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
      '    <title>' + esc(name) + '</title>',
      //Black, not white, for the moment between the first byte and the loader mounting: the
      //runtime scripts below block the body, and a white flash before a black curtain is worse
      //than either alone.
      '    <style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000; }</style>',
      '',
      '    <!-- A-Frame from CDN. Everything below is served from this folder, so the build',
      '         works from any static host and any subdirectory. -->',
      '    <script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>',
      '',
      tags,
      '  </head>',
      '  <body>',
      //THE CURTAIN, before the scene: it holds until terrain, objects, roads and lighting have
      //settled, then offers Enter (runtime/components/aland-loader.js).
      '    <script>ALand.loading.mount(' + mountArgs + ');</script>',
      //This scene must MATCH THE EDITOR (bridge.js mountScene), minus the authoring-only
      //components. background + fog are the editor's; a page that later mounts a real sky
      //dome should drop them, because an atmosphere extinguishes the far field itself and
      //doing it twice reads as haze.
      '    <a-scene light="defaultLightsEnabled: false"',
      '             background="color: #87ceeb"',
      '             fog="type: exponential; color: #87ceeb; density: 0.0005"',
      '             shadow="type: pcfsoft"',
      '             renderer="antialias: true; sortTransparentObjects: true; toneMapping: ACESFilmic; exposure: 1">',
      //The terrain lights itself: land-terrain's `sun: auto` builds a directional/ambient
      //pair from map.json's `sun` block and stands down the moment a sibling sky authors a
      //directional light of its own. lodBands is emitted because the DEFAULT ladder is sized
      //for a test world, and a saturating ladder is the horizon pop.
      '      <a-land-terrain src="./map.json" lod-bands="' + bands + '"></a-land-terrain>',
      //near: 0.3 — A-Frame's default is 0.005 m, and depth precision goes with the near
      //plane: at 5 mm the far field quantizes into metre-thick bands and z-fights against
      //itself. Same value and same reason as the editor.
      '      <a-camera position="' + s.x + ' ' + s.y + ' ' + s.z + '" rotation="-40 0 0"',
      '                camera="near: 0.3"',
      '                wasd-controls="acceleration: 200"',
      '                aland-fly-controls="speed: 120"',
      '                look-controls="reverseMouseDrag: true"></a-camera>',
      //An open seat for a visitor's own avatar, arriving at the world's spawn pin (?spawn=<id>
      //picks another). Without an avatar system on the page it does nothing at all.
      '      <a-avatar-slot></a-avatar-slot>',
      '    </a-scene>',
      '  </body>',
      '</html>',
      ''
    ].join('\n');
  }
  function esc(s){
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  //--- the bake prelude -------------------------------------------------------------------------
  //Flatten the op log to tiles and re-export every derived subsystem, so the copy phase below
  //has something current to copy. Resolves to a report for the ledger; NEVER rejects.
  //
  //NON-ABORTING, and that is a considered choice rather than laziness. ALandEditor.bake is
  //already internally non-aborting per subsystem (see _step/_derived in save.js) — a failing
  //water solve does not abandon tiles that are already written. Extending the same rule here
  //means a bake that dies outright still leaves you a build from whatever is on disk, which
  //is the difference between "ships stale lighting" and "ships nothing at all". The failure
  //is loud: console.error, `bake.status === 'failed'` in dist.json, and a red line in the
  //Compile modal.
  function _bakePrelude(director, opts){
    if(opts.bake === false) return Promise.resolve({status: 'skipped', reason: 'opts.bake === false'});
    if(!B.bake) return Promise.resolve({status: 'skipped', reason: 'save.js not loaded'});
    if(opts.onProgress) opts.onProgress(0, 0, 'baking…');
    var t = Date.now();
    return Promise.resolve()
      .then(function(){
        //FLUSH THE IN-MEMORY MAP TO DISK FIRST. There are two writers of map.json and they do
        //not share a copy: writeMapJson persists director.mapJson (materials, bounds — the
        //editing session's truth), while the bake's exporters each FETCH map.json, add their
        //block, and POST it back. So the exporters build on whatever is on disk. Flushing here
        //is what stops a session's unsaved material edits from being dropped by the first
        //exporter that round-trips.
        return B.writeMapJson ? B.writeMapJson(director) : null;
      })
      //Forward the bake's own phases into the compile's progress. The prelude is the long
      //pole (it folds every tile now), and reporting `baking...` with total 0 for minutes was
      //the reason the bar sat indeterminate through the slowest part of the build.
      .then(function(){
        return B.bake(director, {
          onProgress: function(done, total, phase, unit){
            if(opts.onProgress) opts.onProgress(done, total, phase || 'baking…', unit || 'tiles');
          }
        });
      })
      .then(function(tiles){
        //B._bakeReport is the per-subsystem census ALandEditor.bake leaves behind. Carry it
        //whole — the interesting field is `steps[].status`, where 'empty' means the refresh
        //claimed there was something to export and the exporter disagreed.
        var rep = B._bakeReport || {steps: []};
        return {status: rep.failed ? 'partial' : 'ok', tiles: tiles | 0,
                ms: Date.now() - t, steps: rep.steps || [], failed: rep.failed | 0};
      }, function(err){
        console.error('[a-faraway-land compile] the bake prelude FAILED — this build ships whatever ' +
                      'was already on disk, which may be stale or empty.', err);
        return {status: 'failed', ms: Date.now() - t,
                error: String((err && err.message) || err),
                steps: (B._bakeReport && B._bakeReport.steps) || []};
      });
  }

  //--- the stale-carve check --------------------------------------------------------------------
  //A build ships each road TWICE, from two different sources, and assumes they agree:
  //  • its GEOMETRY from the live route solve (routeRecords → RouteMeshBuilder._baseSampler, which
  //    in a build has no ground sampler and draws the strip at `solve.y + surfaceOffset`), and
  //  • the GROUND under it from the carve grids FILED in the op log, folded into the tiles.
  //A carve is only re-filed when its route is edited, so a world carved under older rules keeps
  //the old grids indefinitely while its solve moves on. The editor never shows it — there the
  //ribbon drapes over whatever ground is live — and the build shows it as roads sunk into the
  //terrain with the ground crumpling up through every junction. greenfield shipped exactly that
  //on 2026-09-20: carves filed at 11:57 on Aug 31, BEFORE that day's two road-rule fixes, never
  //re-filed, and re-baked into fresh tiles three weeks later (route-2 off by 3.45 m).
  //
  //WHAT IS MEASURED: roadFitAudit — the lod-0 ground under every road station against the height
  //the build draws the road at. That is the symptom itself. (The first version of this gate used
  //carveAudit's worst cell at 5 cm, and on greenfield, right after a clean recarveRoutes, it
  //flagged 4 carves over a −0.61 m cell on a SHOULDER while every centreline sat within 1–3 cm
  //rms. A gate that cries wolf on a correct build teaches you to ignore it.) carveAudit is still
  //asked one thing it alone knows: carves still FILED for a route or junction that is gone.
  //
  //WARN, NEVER FIX: a build does not edit the authored layer stack (Dante's call). The cure is
  //"Re-carve roads" (Compile dialog or Paths panel → B.fixRoads), then Save, then compile again.
  //
  //Resolves to [] (clean), an array of stale roads/carves, or 'unchecked' — and NEVER rejects,
  //same rule as the prelude: a failed diagnostic must not cost you the build.
  //What counts as stale is roadFitAudit's own `stale` flag (B.ROAD_FIT in layer-bridge.js), so
  //this gate and the Re-carve buttons can never disagree about it.
  function _carveCheck(){
    if(!B.roadFitAudit) return Promise.resolve('unchecked');
    var stale = [];
    return Promise.resolve()
      .then(function(){ return B.roadFitAudit({quiet: true}); })
      .then(function(rows){
        if(!rows) return 'unchecked';
        //The ground never finished composing (noise fields / delta assets still missing): the
        //numbers are about half-loaded ground, so claim nothing either way.
        if(rows.some(function(r){ return r.provisional; })){
          console.warn('[a-faraway-land compile] roads could not be verified — the terrain had not ' +
                       'finished loading its noise fields / delta assets.');
          return 'unchecked';
        }
        for(var i = 0; i < rows.length; i++){
          var r = rows[i];
          if(!r.stale) continue;
          stale.push({route: r.route, worstM: +r.worstM.toFixed(3), rmsM: +r.rmsM.toFixed(3),
                      at: r.at ? [Math.round(r.at[0]), Math.round(r.at[1])] : null});
        }
        //Orphans: still filed, still cut into the ground, nothing draws a road there.
        if(!B.carveAudit) return rows;
        return Promise.resolve(B.carveAudit({quiet: true})).then(function(cr){
          (cr || []).forEach(function(c){ if(c.gone) stale.push({carve: c.carve, gone: true}); });
          return rows;
        }, function(){ return rows; });
      })
      .then(function(rows){
        if(rows === 'unchecked') return rows;
        stale.sort(function(a, b){ return Math.abs(b.worstM || 0) - Math.abs(a.worstM || 0); });
        if(stale.length){
          console.warn('[a-faraway-land compile] ' + stale.length + ' road(s)/carve(s) are STALE — the ' +
            'roads in this build are drawn from the current solve but the ground under them was ' +
            'cut to an older one, so they will sink into it and crumple at junctions:\n  ' +
            stale.map(function(c){
              return c.gone ? c.carve + ' — still filed, but its route/junction is gone'
                : c.route + ' ground off the road by up to ' + (c.worstM > 0 ? '+' : '') +
                  c.worstM.toFixed(2) + ' m' + (c.at ? ' at ' + c.at[0] + ', ' + c.at[1] : '') +
                  ' (rms ' + c.rmsM.toFixed(2) + ' m)';
            }).join('\n  ') +
            '\nFix: "Re-carve roads" in the Compile dialog or the Paths panel (or `await ALandEditor.fixRoads()`), ' +
            'then Save and compile again. This build was NOT changed to hide it.');
        }
        return stale;
      })
      .then(null, function(err){
        console.warn('[a-faraway-land compile] stale-road check could not run — roads unverified.', err);
        return 'unchecked';
      });
  }

  //--- the compile ------------------------------------------------------------------------------
  //opts: { onProgress(done, total, phase), resume: bool, bake: bool }
  //Returns Promise<dist.json>.
  //
  //COMPILE BAKES FIRST (opts.bake, default true). The compiler only ever COPIES what is
  //already on disk — it enumerates tiles from each exporter's `wrote` index and reads the
  //lighting/water/physics blocks out of map.json. So a project whose authoring lives in the
  //op log but was never flattened compiles perfectly and ships the flat scaffold, and one
  //whose lights were baked in-memory but never exported compiles to unlit terrain. Both are
  //silent: nothing is missing, the ledger is clean, and the world is simply wrong.
  //
  //Making the bake a separate button meant that trap was one forgotten click away, every
  //time. It is a prelude now. Pass `bake: false` only when you know the tiles on disk are
  //already current (e.g. a resumed build) and want to skip the minutes.
  B.compile = function(director, opts){
    opts = opts || {};
    director = director || B.director;
    if(!director || !director.mapJson) return Promise.reject(new Error('no project loaded'));
    if(!B._postFile) return Promise.reject(new Error('compile needs the editor write bridge'));

    var t0 = Date.now();
    var buildId = Date.now().toString(36);
    var name = (B._manifest && B._manifest.name) || B.projectId || 'world';
    var mapJson = director.mapJson;
    var ledger = null, phases = null, bakeReport = null, objectScene = null, routesStale = 'unchecked';
    var credits = null, shipped = null, distMap = null;
    optStats = {}; optBroken = false; optKtx2 = {}; optKindOff = {}; optFailed = {}; fileVersions = {};
    var optSettings = (opts.optimize === false || B.distOptimize === false) ? null
                    : Object.assign({}, OPTIMIZE_DEFAULTS, B.distOptimize || {}, opts.optimize || {});

    //Sidecars name the assets to copy; navmesh.json carries its own tile index.
    //A Solve Water still running finishes (and files its Channels carve) BEFORE anything is
    //saved or baked: see B.awaitWaterSolve.
    if(B._waterSolvePromise && opts.onProgress) opts.onProgress(0, 0, 'waiting for the water solve…');
    return (B.awaitWaterSolve ? B.awaitWaterSolve() : Promise.resolve()).then(function(){
      return _bakePrelude(director, opts);
    }).then(function(rep){
      bakeReport = rep;
      //AFTER the prelude, not before: the bake has quiesced the fold, so the audit reads the
      //ground the tiles were just written from rather than one mid-recompute.
      //⚠ AND BEFORE objectSceneJson → routeRecords, which ships whatever _ensureRouteSolve hands
      //back. A road's FIRST solve is made against coarse resident ground and is only replaced
      //once its lod-0 corridor loads; roadFitAudit waits that out for every road (measured: a
      //first solve off by 3.87 m, the settled one fitting to 4.6 cm). So this check is also what
      //guarantees the build ships settled solves — keep it ahead of the export.
      return _carveCheck().then(function(st){ routesStale = st; return rep; });
    }).then(function(rep){
      //RE-READ map.json FROM DISK, and do not be tempted back to director.mapJson.
      //
      //exportLightTiles / exportWaterTiles / exportNavmeshTiles each `loadManifestJson(MAP_URL)`,
      //add their block to THAT object, and POST it — they never touch the in-memory map the
      //editor is holding. So after a bake that exported 682 lighting files, director.mapJson
      //still has no `lighting` key, the plan reports features.lighting === false, and the build
      //ships unlit terrain while the console says the export succeeded. Which is exactly what
      //it did: re-reading the in-memory object was a no-op dressed up as a fix.
      //
      //The prelude flushed director.mapJson to disk before baking, so disk is now the superset:
      //the session's edits plus every block the exporters just added.
      return rep.status === 'skipped' ? null : loadJson('map.json');
    }).then(function(disk){
      if(disk) mapJson = disk;
      else if(bakeReport.status !== 'skipped'){
        //Nothing to fall back to but the pre-bake map, so say what the build will be missing.
        console.warn('[a-faraway-land compile] could not re-read map.json after the bake — planning ' +
                     'from the in-memory map, which does not carry the lighting/water/physics ' +
                     'blocks the exporters just wrote. This build may ship without them.');
      }
      //Flush the object LIBRARY before reading it. The instances come from the live layer stack
      //(objectSceneJson) but the assets they name come from objects.json on DISK — so a model
      //imported (or re-configured: "Is buoyant") since the last ⌘S compiled as placements
      //pointing at an asset id the build had never heard of, and the runtime dropped them as
      //missing. Same rule as map.json above: the build ships the session, not the last save.
      var flush = B.saveObjects ? B.saveObjects()['catch'](function(err){
        console.warn('[a-faraway-land compile] could not save the object library before compiling — ' +
                     'objects imported since the last save may be missing from this build', err);
      }) : Promise.resolve();
      return flush;
    }).then(function(){
      return Promise.all([
        loadJson('objects.json'), loadJson('sounds.json'),
        loadJson('cookies.json'), loadJson('navmesh.json'),
        loadJson('soundscape.json'), loadJson('lights.json')
      ]);
    }).then(function(side){
      var sidecars = {objects: side[0], sounds: side[1], cookies: side[2], soundscape: side[4]};
      B._distNavIndex = (side[3] && side[3].tiles && side[3].tiles.wrote) || null;
      objectScene = objectSceneJson(sidecars);
      //Everything below plans from what the world USES, not from the whole library.
      shipped = shippedSidecars(sidecars, objectScene, side[5]);
      phases = planFiles(mapJson, shipped);
      credits = B.creditsFor(shipped, mapJson);

      var total = phases.reduce(function(n, p){ return n + p.files.length; }, 0);
      ledger = {
        version: 1, buildId: buildId, builtAt: Date.now(), world: name,
        map: 'map.json', runtime: {dir: 'lib', scripts: RUNTIME_JS.slice()},
        phases: phases.map(function(p){ return {name: p.name, total: p.files.length, done: 0}; }),
        cursor: null, missing: [], total: total,
        //What the bake prelude did, verbatim from B._bakeReport (or {status:'skipped'}).
        //Recorded because "the build is missing X" and "the bake that produces X failed" are
        //the same symptom from dist/, and only this tells them apart after the fact.
        bake: bakeReport,
        //Route carves that no longer match their roads (see _carveCheck): [] = clean,
        //'unchecked' = the audit could not run. Non-empty means the roads in this build are wrong.
        routesStale: routesStale,
        //Which subsystems this build actually contains. index.html and any future loader
        //branch on these, so a world with no water never pays for the water reader.
        features: {
          water:   !!(mapJson.sources && mapJson.sources.waterLevel),
          navmesh: !!(mapJson.physics),
          lighting: !!(mapJson.lighting),
          sound:   !!side[0] || !!side[1],
          //True only when objects.json was actually written with instances in it — the flag
          //means "this build renders placed objects", not "this project has some". Shipping
          //42 GLBs nothing places is still `objects: false` — and so is a world whose
          //objects.json exists only because it has roads in it.
          objects: !!(objectScene && objectScene.counts.instances),
          //Same rule, for roads: true only when solved routes actually went into the file.
          //objects.json can now be written for routes ALONE (a world of paths and no placed
          //models is a real world), so these two flags are genuinely independent.
          routes: !!(objectScene && objectScene.routes && objectScene.routes.length),
          //Reserved: nothing populates these yet, and index.html must not claim otherwise.
          imposters: false, textureLOD: false,
          //Models that ship LOD levels (objects.json `lods`), streamed coarse-first by ObjectScene.
          objectLOD: !!(objectScene && (objectScene.assets || []).some(function(x){ return x.lods && x.lods.length; }))
        },
        //Census, so "where did my trees go" is answerable from dist.json alone.
        objects: objectScene ? objectScene.counts : null,
        //What the libraries held versus what this build ships (names), so a missing or surprising
        //asset is answerable from dist.json: `excluded` = nothing in the world uses it.
        assets: shipped.report,
        //Registered material extensions, replayed by the runtime before the first
        //ObjectMaterial.adopt() — a standalone build otherwise patches nothing, because the
        //hooks are registered by editor code that does not ship.
        materialExtensions: extensionChunks(director),
        //Reserved slots so the deferred slices add a VALUE, not a key.
        index: {objects: null, textures: null}
      };
      return B._postFile(distPath('dist.json'), B._jsonToBase64(ledger));
    }).then(function(){
      //map.json first: if the build is interrupted, a dist/ with a valid map and partial
      //tiles still opens (missing tiles read as absent), where the reverse does not.
      distMap = B.distMapJson(mapJson, buildId, credits);
      return B._postFile(distPath('map.json'), B._jsonToBase64(distMap));
    }).then(function(){
      //Before the GLBs it names, so an interrupted build never leaves a manifest promising
      //assets that are not there — ObjectScene skips what it cannot load, but the reverse
      //(assets present, manifest absent) is the harmless direction.
      if(!objectScene) return null;
      return B._postFile(distPath('objects.json'), B._jsonToBase64(objectScene));
    }).then(function(){
      return B._postFile(distPath('index.html'), b64utf8(indexHtml(name, ledger.features, mapJson, buildId, credits)));
    }).then(function(){
      return optPreflight(optSettings);
    }).then(function(){
      var done = 0;
      var chain = Promise.resolve();
      phases.forEach(function(ph, pi){
        chain = chain.then(function(){
          return pool(ph.files, CONCURRENCY, function(rel){
            if(ph.runtime) return copyRuntime(rel);
            var dest = (ph.remap && ph.remap[rel]) || rel;
            if(optSettings && ph.optimize && ph.optimize[rel]){
              return optimizeOne(rel, dest, ph.optimize[rel], optSettings).then(function(ok){
                if(ok) return true;
                if(ph.keepNameOnFallback && ph.remap) delete ph.remap[rel];   //originals keep their names
                return copyOne(rel, ph.keepNameOnFallback ? rel : dest, ph.optional);
              });
            }
            return copyOne(rel, dest, ph.optional);
          }, function(d){
            done++;
            if(opts.onProgress) opts.onProgress(done, ledger.total, ph.name, 'files');
            if(done % LEDGER_EVERY === 0){
              ledger.phases[pi].done = d;
              ledger.cursor = {phase: ph.name, index: d};
              B._postFile(distPath('dist.json'), B._jsonToBase64(ledger));
            }
          }).then(function(res){
            ledger.phases[pi].done = res.done - res.failed.length;
            res.failed.forEach(function(f){
              //A sparse tile that is missing means the index lied — that is the one failure
              //worth shouting about, because TileStreamer will negative-cache it forever.
              ledger.missing.push({phase: ph.name, file: f.job, error: f.error});
            });
            if(ph.name === 'objects'){
              var texAll = ph.files.filter(function(f){ return f.indexOf('objects/textures/') === 0; });
              var texBad = res.failed.filter(function(f){ return String(f.job).indexOf('objects/textures/') === 0; });
              if(texAll.length) console.info('[a-faraway-land compile] object textures: ' +
                (texAll.length - texBad.length) + ' of ' + texAll.length + ' shipped (Materials tab maps)');
              if(texBad.length) console.warn('[a-faraway-land compile] these Materials-tab textures could not be ' +
                'copied, so those objects will not match the editor in the build: ' +
                texBad.map(function(f){ return f.job; }).join(', '));
            }
            if(res.failed.length && ph.dense){
              console.warn('[a-faraway-land compile] ' + ph.name + ': ' + res.failed.length +
                           ' of ' + ph.files.length + ' files could not be copied — see dist.json.missing');
            }
          });
        });
      });
      return chain;
    }).then(function(){
      //objects.json was written before its models were copied; only now is it known which of them
      //the size pass turned into KTX2 GLBs (with a -fallback.glb beside them) and which Materials-tab
      //maps got a .ktx2. Re-written only when something did.
      if(!objectScene) return null;
      var changed = false, tex = [];
      (objectScene.assets || []).forEach(function(a){
        var k = optKtx2[a.url];
        if(k && k.converted > 0){ a.fallback = a.url.replace(/(\.glb)?$/i, '-fallback.glb'); changed = true; }
        (a.lods || []).forEach(function(l){
          var kl = l && optKtx2[l.url];
          if(kl && kl.converted > 0){ l.fallback = l.url.replace(/(\.glb)?$/i, '-fallback.glb'); changed = true; }
        });
      });
      Object.keys(optKtx2).forEach(function(dest){
        if(dest.indexOf('objects/textures/') === 0 && optKtx2[dest].converted > 0) tex.push(dest.slice('objects/textures/'.length));
      });
      if(tex.length){ objectScene.ktx2Textures = tex.sort(); changed = true; }
      if(!changed) return null;
      return B._postFile(distPath('objects.json'), B._jsonToBase64(objectScene));
    }).then(function(){
      //"Encrypt object files": every model and object texture just written, encrypted in place.
      //After the size pass (it encrypts the bytes that ship) and before applyVersions (the content
      //versions must be of the encrypted bytes).
      return encryptObjects(objectScene, phases, ledger, opts);
    }).then(function(){
      //AFTER the copies: the bake reads the same project files the materials phase just shipped,
      //and the PNGs are in dist/ before map.json ever promises the arrays that replace them.
      if(opts.ktx2 === false || B.distKtx2 === false){
        ledger.materialArrays = {status: 'skipped', reason: 'turned off'};
        return null;
      }
      var routeMats = ((objectScene && objectScene.routes) || []).map(function(r){
        return r && r.params && r.params.materialId;
      }).filter(Boolean);
      return bakeMaterialArrays(distMap, buildId, routeMats, function(phase, done, total, unit){
        if(opts.onProgress) opts.onProgress(done, total, phase, unit);
      }).then(function(rep){
        ledger.materialArrays = {status: rep.status, reason: rep.reason || null,
                                 block: rep.block || null, files: rep.result ? rep.result.files : null};
        if(rep.status !== 'ok'){
          console.info('[a-faraway-land compile] terrain textures ship as PNG (RGBA8 at runtime): ' + rep.reason);
          return null;
        }
        var b = rep.block;
        var colourMB = function(bpt){ return b.width * b.height * b.layers * 3 * bpt * 4 / 3 / (1024 * 1024); };
        var mb = 0;
        Object.keys(rep.result.files || {}).forEach(function(k){ mb += rep.result.files[k].bytes / 1e6; });
        console.log('[a-faraway-land compile] terrain textures → KTX2 UASTC (' + b.encoder + '): ' + b.layers +
                    ' layers at ' + b.width + 'x' + b.height + ', ' + mb.toFixed(0) + ' MB on disk. Albedo+normal+ORM ' +
                    'in VRAM: ~' + colourMB(4).toFixed(0) + ' MB as RGBA8 → ~' + colourMB(1).toFixed(0) + ' MB as BC7/ASTC');
        distMap.materialArrays = b;
        return B._postFile(distPath('map.json'), B._jsonToBase64(distMap));
      });
    }).then(function(){
      return applyVersions(distMap, objectScene, phases, ledger, buildId, name, mapJson, credits);
    }).then(function(){
      //soundscape.json is written AFTER the copy: a clip re-encoded to .ogg changes its url, and
      //only now do we know which clips actually were.
      var snd = phases.filter(function(p){ return p.name === 'sounds'; })[0];
      var ss = shipped.soundscape;
      if(ss && Array.isArray(ss.assets) && snd && snd.remap){
        ss = Object.assign({}, ss, {assets: ss.assets.map(function(a){
          var to = a && snd.remap[a.url];
          return to ? Object.assign({}, a, {url: to}) : a;
        })});
        shipped.soundscape = ss;
      }
      return ss ? B._postFile(distPath('soundscape.json'), B._jsonToBase64(ss)) : null;
    }).then(function(){
      //Names AFTER the size pass (a .wav that became .ogg keeps its place in the build).
      var snd = phases.filter(function(p){ return p.name === 'sounds'; })[0];
      if(snd && snd.remap){
        shipped.sounds = Object.assign({}, shipped.sounds, {assets: shipped.sounds.assets.map(function(a){
          var to = snd.remap['sounds/' + a.file];
          return to ? Object.assign({}, a, {file: to.replace(/^sounds\//, '')}) : a;
        })});
      }
      return pruneDist(shipped).then(function(removed){ ledger.pruned = removed; });
    }).then(function(){
      ledger.cursor = null;
      ledger.optimized = optSettings ? {settings: optSettings, broken: optBroken, kindsOff: optKindOff,
                                        failed: optFailed, tools: optTools, stats: optStats} : null;
      ledger.ms = Date.now() - t0;
      return B._postFile(distPath('dist.json'), B._jsonToBase64(ledger)).then(function(){
        var bad = ledger.missing.length;
        console.log('[a-faraway-land compile] ' + name + ' → dist/ · ' + ledger.total + ' files · ' +
                    (ledger.ms / 1000).toFixed(1) + 's · build ' + buildId +
                    (bad ? ' · ' + bad + ' MISSING (see dist.json)' : ''));
        Object.keys(optStats).forEach(function(k){
          var o = optStats[k];
          console.log('[a-faraway-land compile] size pass · ' + k + ': ' + o.optimized + ' of ' + o.files +
                      ' re-encoded · ' + (o.bytesIn / 1e6).toFixed(0) + ' MB → ' + (o.bytesOut / 1e6).toFixed(0) + ' MB' +
                      (o.ktx2 ? ' · ' + o.ktx2 + ' texture(s) → KTX2 (BC7/ASTC on the GPU)' : ''));
          if(o.ktx2Failed) console.warn('[a-faraway-land compile] size pass · ' + k + ': ' + o.ktx2Failed +
                                        ' file(s) could NOT be compressed to KTX2 and ship uncompressed: ' + o.ktx2Error);
        });
        if(ledger.materialArrays && ledger.materialArrays.status === 'failed'){
          console.warn('[a-faraway-land compile] terrain textures could NOT be compressed to KTX2 and ship as PNG: ' +
                       ledger.materialArrays.reason);
        }
        ['objects', 'sounds', 'cookies'].forEach(function(k){
          var r = ledger.assets[k];
          if(!r || (!r.included.length && !r.excluded.length)) return;
          console.log('[a-faraway-land compile] ' + k + ': shipping ' + r.included.length + ' of ' +
                      (r.included.length + r.excluded.length) +
                      (r.excluded.length ? ' · left out (unused): ' + r.excluded.join(', ') : ''));
        });
        if(ledger.bake && ledger.bake.status !== 'skipped'){
          console.log('[a-faraway-land compile] bake prelude: ' + ledger.bake.status + ' · ' +
                      (ledger.bake.tiles | 0) + ' tiles · ' +
                      ((ledger.bake.ms || 0) / 1000).toFixed(1) + 's — ' +
                      (ledger.bake.steps || []).map(function(s){
                        return s.name + '=' + s.status + (s.files ? '(' + s.files + ')' : '');
                      }).join(' '));
        }
        if(ledger.routesStale && ledger.routesStale.length && ledger.routesStale !== 'unchecked'){
          console.warn('[a-faraway-land compile] ⚠ ' + ledger.routesStale.length + ' STALE road(s)/carve(s) ' +
                       'shipped — roads will sit wrong against the ground. See dist.json routesStale; ' +
                       'fix with "Re-carve roads", then Save + compile.');
        }
        if(!ledger.features.lighting){
          //The bake now runs as a prelude, so "you forgot to bake" is no longer the likely
          //cause — say what actually is. The parked light bake lives in memory and dies with
          //the tab, so a reload between baking the lighting and compiling loses it.
          console.log('[a-faraway-land compile] no lighting block in map.json — this build ships ' +
                      'unlit terrain. The bake exports lighting only when a light bake is ' +
                      'parked in THIS tab: open Lighting ▸ Bake, then compile without reloading.');
        }
        return ledger;
      });
    });
  };

  //--- content versions: the last rewrite of the manifests ------------------------------------------
  //Everything is copied and every hash is in (fileVersions, the KTX2 arrays' own). Re-point each
  //versioned URL at its content: a tile source by the hash of ALL its tiles (one template carries
  //every tile, so one tile changing re-versions that source and no other), each material image,
  //the terrain arrays, every model / LOD / fallback / collider and Materials-tab map, the loading
  //image and every runtime script. map.json, objects.json and index.html are re-written; they stay
  //unversioned themselves (they are what a page fetches first — serve them uncached).
  function applyVersions(distMap, objectScene, phases, ledger, buildId, name, mapJson, credits){
    if(!distMap) return Promise.resolve();
    var ver = function(rel){ return fileVersions[String(rel).replace(/\?.*$/, '')] || null; };
    var withVer = function(url){
      if(typeof url !== 'string' || !url || url.indexOf('data:') === 0) return url;
      var base = url.replace(/\?b=[^&]*$/, ''), v = ver(base);
      return v ? base + '?b=' + v : url;
    };
    var counted = 0;
    //Tile sources: one version per pyramid.
    var sourceJobs = Object.keys(distMap.sources || {}).map(function(k){
      var s = distMap.sources[k], ph = phases.filter(function(p){ return p.name === 'tiles/' + k; })[0];
      if(!s || typeof s.url !== 'string' || !ph || !ph.files.length) return Promise.resolve();
      var hs = [];
      for(var i = 0; i < ph.files.length; i++){
        var h = fileVersions[ph.files[i]];
        if(!h){
          //Missing ones are the missing tiles, already listed in dist.json: they do not change the
          //content of what shipped. Any tile copied WITHOUT a hash, though, means no WebCrypto —
          //then the build id stays on this source.
          if(!ledger.missing.some(function(m){ return m.file === ph.files[i]; })) return Promise.resolve();
          continue;
        }
        hs.push(ph.files[i] + ':' + h);
      }
      var enc = (typeof TextEncoder !== 'undefined') ? new TextEncoder().encode(hs.join('\n')) : null;
      return (enc ? sha12(enc) : Promise.resolve(null)).then(function(v){
        if(!v) return;
        s.url = s.url.replace(/\?b=[^&]*$/, '') + '?b=' + v;
        counted++;
      });
    });
    return Promise.all(sourceJobs).then(function(){
      (distMap.materials || []).forEach(function(m){
        ['albedo', 'normal', 'orm', 'height', 'emissive'].forEach(function(slot){
          if(typeof m[slot] === 'string' && ver(m[slot])){ m[slot] = withVer(m[slot]); counted++; }
        });
      });
      if(distMap.presentation && distMap.presentation.loadingImage) distMap.presentation.loadingImage = withVer(distMap.presentation.loadingImage);
      var ma = distMap.materialArrays, mf = ledger.materialArrays && ledger.materialArrays.files;
      if(ma && mf){
        ['albedo', 'normal', 'orm'].forEach(function(k){
          if(mf[k] && mf[k].sha && typeof ma[k] === 'string'){ ma[k] = ma[k].replace(/\?b=[^&]*$/, '') + '?b=' + mf[k].sha; counted++; }
        });
      }
      //The credits' previews name files: follow a .wav that became .ogg, then version them. These
      //lines are the same objects in distMap.presentation and in the index.html written below.
      var sndPh = phases.filter(function(p){ return p.name === 'sounds'; })[0];
      (credits || []).forEach(function(c){
        (c.previews || []).forEach(function(v){
          if(v.url) v.url = withVer((v.kind === 'sounds' && sndPh && sndPh.remap && sndPh.remap[v.url]) || v.url);
        });
      });
      var writes = [B._postFile(distPath('map.json'), B._jsonToBase64(distMap))];
      if(objectScene){
        (objectScene.assets || []).forEach(function(a){
          ['url', 'fallback', 'collider'].forEach(function(k){ if(a[k] && ver(a[k])){ a[k] = withVer(a[k]); counted++; } });
          (a.lods || []).forEach(function(l){
            if(!l) return;
            ['url', 'fallback'].forEach(function(k){ if(l[k] && ver(l[k])){ l[k] = withVer(l[k]); counted++; } });
          });
        });
        //Materials-tab maps are fetched by NAME (ObjectScene builds the URL), so their versions
        //travel as a table: name → version of the file, and name + '.ktx2' → of its .ktx2.
        var tv = {};
        Object.keys(fileVersions).forEach(function(rel){
          if(rel.indexOf('objects/textures/') === 0) tv[rel.slice('objects/textures/'.length)] = fileVersions[rel];
        });
        if(Object.keys(tv).length){ objectScene.textureVersions = tv; counted += Object.keys(tv).length; }
        writes.push(B._postFile(distPath('objects.json'), B._jsonToBase64(objectScene)));
      }
      writes.push(B._postFile(distPath('index.html'), b64utf8(indexHtml(name, ledger.features, mapJson, buildId, credits, ver))));
      ledger.versions = {by: 'content', files: Object.keys(fileVersions).length, urls: counted};
      return Promise.all(writes);
    });
  }

  //--- the GPU-texture pass: terrain materials → KTX2 ---------------------------------------------
  //The terrain's albedo, normal and ORM arrays as Basis Universal UASTC (editor/scripts/bake-ktx2.mjs),
  //one 2D-array file per map, which the runtime transcodes to BC7 / ASTC at load: 1 byte per texel
  //against RGBA8's 4, so 30 materials at 2048² go from ~2 GB of colour arrays to ~640 MB.
  //
  //THE LAYERS ARE DRAWN BY THE RUNTIME'S OWN CODE. Each material's maps are fetched from the
  //project (the very files this build just copied), rasterized by MaterialLibrary._rasterizeLayer
  //(rescale to the array size, neutral fills, DX→GL normal flip, ORM routing: exactly what the
  //runtime's PNG path does) and posted raw to the dev server, which encodes them. So the baked
  //layer and the PNG path start from identical pixels.
  //
  //OPTIONAL, ALWAYS. No encoder on this machine, an encoder that fails, a server that predates
  //these endpoints: the build ships without `materialArrays` and the runtime builds RGBA8 arrays
  //from the PNGs, which ship either way (they are also the runtime's fallback if a visitor's
  //device cannot use the KTX2). Height and emissive are never baked: the height array stays
  //uncompressed because getDisplacementAt reproduces the drawn relief from its exact bytes.
  //
  //Turn it off with `ALandEditor.distKtx2 = false` or `B.compile(dir, {ktx2: false})`; tune it with
  //`ALandEditor.distKtx2 = {uastcLevel: 0..4, rdoLambda: 0 (off) .. 4}`.
  var KTX2_DEFAULTS = {uastcLevel: 2, rdoLambda: 1.0};
  var KTX2_DIR = 'materials/arrays';

  function bakeMaterialArrays(distMap, buildId, routeMaterials, onStep){
    var ML = ALand.runtime && ALand.runtime.MaterialLibrary;
    var mats = (distMap && distMap.materials) || [];
    var n = mats.length;
    var settings = Object.assign({}, KTX2_DEFAULTS, (typeof B.distKtx2 === 'object' && B.distKtx2) || {});
    //Terrain materials follow the PROJECT's Texture compression: each map type is one array file,
    //which holds one format, so a per-material override has nowhere to go.
    settings.mode = textureMode(null);
    var skip = function(reason){ return {status: 'skipped', reason: reason}; };
    if(settings.mode === 'off') return Promise.resolve(skip('Texture compression is Off (Project Properties)'));
    if(!n) return Promise.resolve(skip('no terrain materials'));
    if(!ML || !ML.prototype._rasterizeLayer) return Promise.resolve(skip('MaterialLibrary is not loaded'));
    if(n > 255) return Promise.resolve(skip(n + ' materials: more than one array file can hold'));
    //Progress into the compile's bar: (phase, done, total, unit). The pass has three measurable
    //stages — reading every material's size, drawing every material's layers, encoding each map
    //array — so each drives the bar with its own count rather than parking it at 100%.
    var step = function(phase, done, total, unit){ if(onStep) onStep(phase, done | 0, total | 0, unit || 'materials'); };

    var load = function(rel){
      if(!rel || typeof rel !== 'string' || rel.indexOf('data:') === 0) return Promise.resolve(null);
      return ML.prototype._loadImage(B.projectUrl(rel))['catch'](function(){ return null; });
    };
    //⚠ LET EACH MATERIAL'S IMAGES GO BEFORE THE NEXT ONE LOADS. This pass walks every terrain
    //material in turn, and a decoded 4K image is 64 MB that a browser keeps until it decides to
    //collect it; across thirty materials Firefox ran out and crashed outright (2026-11-29). An
    //image with no src drops its decoded pixels immediately.
    var release = function(imgs){
      for(var i = 0; i < imgs.length; i++){ var im = imgs[i]; if(im && 'src' in im){ try { im.removeAttribute('src'); im.src = ''; } catch(e){} } }
    };
    var colourSet = function(m){
      return Promise.all([load(m.albedo), load(m.normal), load(m.orm)]).then(function(im){
        return {albedo: im[0], normal: im[1], orm: im[2]};
      });
    };
    var job = String(buildId).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 32) || 'build';
    var W = 0, H = 0;

    return fetch('/editor-api/ktx2-probe', {method: 'POST'})
      .then(function(r){ return r.ok ? r.json() : {tools: []}; }, function(){ return {tools: []}; })
      .then(function(pr){
        if(!pr.tools || !pr.tools.length){
          return skip('no KTX2 encoder on this machine (install basisu, or KTX-Software for toktx / ktx)');
        }
        step('terrain textures: measuring', 0, n);
        //Pass 1, sizes: the array is as big as the biggest map (as the runtime's atlas is), fitted
        //to the GPU budget at what a KTX2 texel costs (1 byte colour; height R8, or RGBA8 when a
        //material glows), and snapped to a multiple of 4 (a whole number of compressed blocks).
        var natW = 0, natH = 0, glow = false;
        return mats.reduce(function(chain, m){
          return chain.then(function(){
            step('terrain textures: measuring ' + m.name, mats.indexOf(m), n);
            if(m.emissive) glow = true;
            return Promise.all([colourSet(m), load(m.height), load(m.emissive)]).then(function(r){
              var sz = ML._maxSize({albedo: r[0].albedo, normal: r[0].normal, orm: r[0].orm, height: r[1], emissive: r[2]});
              if(sz){ natW = Math.max(natW, sz.w); natH = Math.max(natH, sz.h); }
              release([r[0].albedo, r[0].normal, r[0].orm, r[1], r[2]]);
            });
          });
        }, Promise.resolve()).then(function(){
          if(!natW || !natH) return skip('no material map could be read');
          var fit = ML._fitAtlas(natW, natH, n, {color: 1, height: glow ? 4 : 1});
          W = Math.max(4, fit.w - fit.w % 4); H = Math.max(4, fit.h - fit.h % 4);
          //Pass 2, layers: one material at a time, so the tab never holds more than one layer set.
          return mats.reduce(function(chain, m, k){
            return chain.then(function(){
              step('terrain textures: drawing ' + m.name, k, n);
              return colourSet(m).then(function(set){
                //colorOnly: this pass ships albedo/normal/ORM, so the height and emissive layers
                //are never built. The sources are let go the moment they are drawn.
                var lay = ML.prototype._rasterizeLayer(set, {normalFlipY: !!m.normalFlipY, ormRouting: m.ormRouting || null,
                                                             colorOnly: true}, W, H);
                release([set.albedo, set.normal, set.orm]);
                var send = function(map, bytes){
                  var q = 'project=' + encodeURIComponent(B.projectId) + '&job=' + job + '&map=' + map +
                          '&layer=' + k + '&w=' + W + '&h=' + H;
                  return fetch('/editor-api/ktx2-layer?' + q, {method: 'POST', body: bytes}).then(function(r){
                    if(!r.ok) return r.text().then(function(t){ throw new Error(map + ' layer ' + k + ': ' + t); });
                  });
                };
                return send('albedo', lay.aData).then(function(){ return send('normal', lay.nData); })
                  .then(function(){ return send('orm', lay.oData); });
              });
            });
          }, Promise.resolve()).then(function(){
            step('terrain textures: encoding (' + settings.mode + ', ' + W + 'x' + H + ')', 0, 3, 'texture maps');
            return fetch('/editor-api/ktx2-bake', {
              method: 'POST', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({project: B.projectId, job: job, layers: n, w: W, h: H,
                                    dest: KTX2_DIR, settings: settings})
            }).then(function(r){
              if(!r.ok) return r.text().then(function(t){ throw new Error('bake: ' + t); });
              return r.json();
            }).then(function(st){ return pollBake(st.id, step, n); });
          }).then(function(result){
            var url = function(map){ return KTX2_DIR + '/' + map + '.ktx2' + (buildId ? '?b=' + buildId : ''); };
            var names = mats.map(function(m){ return m.name; });
            return {
              status: 'ok', result: result,
              block: {
                version: 1, codec: settings.mode === 'quality' ? 'uastc' : settings.mode === 'small' ? 'etc1s' : 'etc1s+uastc',
                mode: settings.mode, width: W, height: H, layers: n, names: names,
                albedo: url('albedo'), normal: url('normal'), orm: url('orm'),
                //Road strips draw a MeshStandardMaterial from a material's own images
                //(RouteMeshBuilder.surfaceMaterialFor), so those materials still load their PNGs whole.
                sources: (routeMaterials || []).filter(function(id){ return names.indexOf(id) >= 0; }),
                encoder: (result && result.tools && result.tools[0]) || null
              }
            };
          });
        });
      })
      .then(null, function(err){
        return {status: 'failed', reason: String(err && err.message || err)};
      });
  }

  function pollBake(id, step, n){
    return new Promise(function(resolve, reject){
      var tick = function(){
        fetch('/editor-api/ktx2-status?id=' + encodeURIComponent(id)).then(function(r){ return r.json(); }).then(function(st){
          if(st.state === 'done') return resolve(st.result);
          if(st.state === 'error') return reject(new Error(st.error));
          if(st.state !== 'running') return reject(new Error('the dev server lost the bake (restarted?)'));
          if(st.map) step('terrain textures: encoding ' + st.map + ' (' + n + ' layers)', st.done | 0, st.total || 3, 'texture maps');
          setTimeout(tick, 1500);
        }, reject);
      };
      tick();
    });
  }
  B._bakeMaterialArrays = bakeMaterialArrays;

  //--- the size pass --------------------------------------------------------------------------
  //WAV/FLAC → Opus and GLB textures → resized WebP, done by the dev server on the way into dist/
  //(editor/optimize-dist.mjs). The project's files are only read. Turn it off with
  //`ALandEditor.distOptimize = false` or `B.compile(dir, {optimize: false})`.
  var OPTIMIZE_DEFAULTS = {soundKbps: 96, maxTex: 2048, webpQuality: 82};
  var optStats = null, optBroken = false, optKtx2 = {}, optKindOff = {}, optFailed = {};
  //WHAT A FAILURE SWITCHES OFF. It used to be everything: the first error of any kind set one
  //flag, and every later model and sound in the build shipped unoptimised under a message blaming
  //ffmpeg — whether the cause was a missing ffmpeg, a dev server started before a new file kind
  //existed (it answers 400 to kinds it does not know), or one image the encoder choked on. Now:
  //  · no endpoint (network error, 404) or no ffmpeg      → the whole pass is off (optBroken = why)
  //  · the running server does not know this kind (400)   → only that kind is off (optKindOff)
  //  · anything else                                      → that ONE file ships as it is (optFailed)
  function optimizeOne(rel, dest, kind, settings){
    //`kind` is a kind name, or {kind, opts} for a file that carries its own options (a
    //Materials-tab map names its KTX2 codec).
    if(kind && typeof kind === 'object'){ settings = Object.assign({}, settings, kind.opts || {}); kind = kind.kind; }
    if(optBroken || optKindOff[kind]) return Promise.resolve(false);
    if(B.distKtx2 === false) settings = Object.assign({}, settings, {ktx2: false});
    //The same tuning as the terrain's arrays ({uastcLevel, rdoLambda}); RDO is what trims a KTX2
    //object texture's download size, which is larger than WebP's (the VRAM is a quarter).
    else if(B.distKtx2 && typeof B.distKtx2 === 'object') settings = Object.assign({}, settings, {ktx2Settings: B.distKtx2});
    return fetch('/editor-api/optimize-asset', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({project: B.projectId, kind: kind, src: rel, dest: dest, opts: settings})
    }).then(function(r){
      if(!r.ok) return r.text().then(function(t){ var e = new Error(t || ('HTTP ' + r.status)); e.status = r.status; throw e; });
      return r.json();
    }).then(function(d){
      var st = optStats[kind] || (optStats[kind] = {files: 0, optimized: 0, bytesIn: 0, bytesOut: 0});
      st.files++; if(d.optimized) st.optimized++; st.bytesIn += d.bytesIn; st.bytesOut += d.bytesOut;
      //KTX2 results, by where the file landed: read back after the copy to tell objects.json which
      //models have a -fallback.glb and which maps have a .ktx2 (objects.json is re-written after the copy).
      if(d.hash) fileVersions[dest] = d.hash;
      if(d.ktx2){
        optKtx2[dest] = d.ktx2;
        if(d.ktx2.fallbackHash) fileVersions[dest.replace(/(\.glb)?$/i, '-fallback.glb')] = d.ktx2.fallbackHash;
        if(d.ktx2.hash) fileVersions[dest + '.ktx2'] = d.ktx2.hash;
        st.ktx2 = (st.ktx2 || 0) + (d.ktx2.converted || 0);
        //AN ENCODER THAT FAILS IS NOT "NOTHING TO DO". It used to vanish here: the file shipped
        //with its WebP/PNG, `failed` stayed empty, and a whole build went out uncompressed (~4×
        //the graphics memory) without a word (perf-report-2026-12-05.md §1). Counted per kind,
        //with the first reason, for the summary and the Compile dialog.
        if(/^failed/.test(d.ktx2.reason || '')){
          st.ktx2Failed = (st.ktx2Failed || 0) + 1;
          if(!st.ktx2Error) st.ktx2Error = String(d.ktx2.reason).replace(/^failed:\s*/, '').slice(0, 300);
        }
      }
      return true;
    }, function(err){
      var msg = String((err && err.message) || err);
      if(!err || !err.status || err.status === 404 || err.status === 405){
        optBreak('the dev server has no size pass — restart it (' + msg + ')');
      } else if(/ffmpeg[^\n]*ENOENT|ENOENT[^\n]*ffmpeg/i.test(msg)){
        optBreak('ffmpeg was not found on this computer — install it, then restart the dev server');
      } else if(err.status === 400 && /expected \{/.test(msg)){
        if(!optKindOff[kind]) console.warn('[a-faraway-land compile] the running dev server predates "' + kind +
          '" files, so they ship as they are — restart the dev server to optimise them');
        optKindOff[kind] = 'the running dev server predates this kind — restart it';
      } else {
        var f = optFailed[kind] || (optFailed[kind] = []);
        if(!f.length) console.warn('[a-faraway-land compile] size pass: ' + rel + ' could not be re-encoded and ships as it is: ' + msg);
        f.push({file: rel, error: msg.slice(0, 300)});
      }
      return false;
    });
  }
  //Ask the dev server which tools are here BEFORE copying, and say so once: a missing ffmpeg turns
  //the pass off with its real name, and a missing KTX2 encoder is reported as "textures ship as
  //Off" rather than discovered silently. A server too old to answer is no reason to stop.
  var optTools = null;
  function optPreflight(settings){
    optTools = null;
    if(!settings) return Promise.resolve();
    return fetch('/editor-api/ktx2-probe', {method: 'POST'})
      .then(function(r){ return r.ok ? r.json() : null; }, function(){ return null; })
      .then(function(p){
        if(!p) return;
        optTools = {ffmpeg: p.ffmpeg === undefined ? 'unknown' : p.ffmpeg, ktx2: p.tools || []};
        if(p.ffmpeg === null) optBreak('ffmpeg was not found on this computer — install it, then restart the dev server');
        console.log('[a-faraway-land compile] size pass tools: ffmpeg ' + (p.ffmpeg || (p.ffmpeg === null ? 'NOT FOUND' : '?')) +
                    ' · KTX2 encoder ' + ((p.tools && p.tools[0]) || 'none (textures ship as they are, i.e. Off)'));
      });
  }

  function optBreak(why){
    if(!optBroken) console.warn('[a-faraway-land compile] size pass unavailable — shipping originals: ' + why);
    optBroken = why;
  }

  //--- "Encrypt object files" (Project Properties → settings.encryption) -----------------------
  //Every file the objects phase shipped — models, LOD levels, colliders, Materials-tab maps — and
  //the siblings the size pass made beside them (-fallback.glb, .ktx2), encrypted in place by the
  //dev server (editor/scripts/asset-crypto.mjs, which also says what this protects and what it
  //does not). objects.json then carries one key per asset ('tex:' + name per map); the project's
  //own key never leaves the .aland. Same key every compile, deterministic IVs: an unchanged file
  //encrypts to the same bytes, keeps its ?b= version, and stays in visitors' caches.
  //
  //ON MEANS ON. Asked to encrypt and unable to, the compile FAILS rather than shipping the files
  //in the clear: the setting exists because some assets' licences ask for it.
  var ENCRYPT_BATCH = 8;
  function encryptObjects(objectScene, phases, ledger, opts){
    var enc = B.assetEncryption ? B.assetEncryption() : {on: false};
    if(!enc.on){ ledger.encryption = {on: false}; return Promise.resolve(); }
    var ph = phases.filter(function(p){ return p.name === 'objects'; })[0];
    var files = [], seen = {};
    var add = function(rel){ if(!seen[rel]){ seen[rel] = 1; files.push(rel); } };
    (ph ? ph.files : []).forEach(function(rel){
      var dest = (ph.remap && ph.remap[rel]) || rel;
      add(dest);
      if(/\.glb$/i.test(dest)) add(dest.replace(/\.glb$/i, '-fallback.glb'));
      if(dest.indexOf('objects/textures/') === 0) add(dest + '.ktx2');
    });
    if(!files.length){ ledger.encryption = {on: true, files: 0}; return Promise.resolve(); }
    var keys = {}, stats = {files: 0, bytesIn: 0, bytesOut: 0, gzip: 0, skipped: 0};
    var batches = [];
    for(var i = 0; i < files.length; i += ENCRYPT_BATCH) batches.push(files.slice(i, i + ENCRYPT_BATCH));
    var done = 0;
    return batches.reduce(function(chain, batch){
      return chain.then(function(){
        return fetch('/editor-api/encrypt-dist', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({project: B.projectId, key: enc.key, files: batch})
        }).then(function(r){
          if(!r.ok) return r.text().then(function(t){
            throw new Error('Encrypt object files: ' + (r.status === 404 ? 'this editor server is too old to encrypt (restart it)' : (t || 'HTTP ' + r.status)));
          });
          return r.json();
        }).then(function(d){
          Object.keys(d.keys || {}).forEach(function(id){ keys[id] = d.keys[id]; });
          Object.keys(d.files || {}).forEach(function(rel){
            var f = d.files[rel];
            fileVersions[rel] = f.hash;
            stats.files++;
            stats.bytesOut += f.bytesOut || 0;
            stats.bytesIn += (f.bytesIn != null ? f.bytesIn : f.bytesOut) || 0;
            if(f.gzip) stats.gzip++;
          });
          stats.skipped += (d.skipped || []).length;
          done += batch.length;
          if(opts.onProgress) opts.onProgress(done, files.length, 'encrypting objects', 'files');
        });
      });
    }, Promise.resolve()).then(function(){
      ledger.encryption = {on: true, files: stats.files, gzipped: stats.gzip, bytesIn: stats.bytesIn, bytesOut: stats.bytesOut};
      console.log('[a-faraway-land compile] encrypted ' + stats.files + ' object files (' + stats.gzip + ' gzipped first): ' +
                  (stats.bytesIn / 1e6).toFixed(1) + ' MB → ' + (stats.bytesOut / 1e6).toFixed(1) + ' MB');
      if(!objectScene) return null;
      //Only the keys this manifest's assets and maps need: an asset nothing places ships no key.
      var out = {};
      (objectScene.assets || []).forEach(function(a){ if(a && keys[a.id]) out[a.id] = keys[a.id]; });
      Object.keys(keys).forEach(function(id){ if(id.indexOf('tex:') === 0) out[id] = keys[id]; });
      objectScene.crypto = {v: 1, alg: 'A256GCM', keys: out};
      return B._postFile(distPath('objects.json'), B._jsonToBase64(objectScene));
    });
  }

  //Copy with an optional destination rename (objects/<id>.glb → objects/<id>/lod0.glb).
  function copyOne(rel, dest, optional){
    if(rel === dest) return copyFile(rel, optional);
    return fetch(B.projectUrl(rel)).then(function(r){
      if(!r.ok){ if(optional) return false; throw new Error(rel + ' → HTTP ' + r.status); }
      return r.blob().then(function(blob){
        return noteBlob(dest, blob).then(function(){ return writeBlob(distPath(dest), blob); });
      }).then(function(){ return true; });
    });
  }

  //The GLSL chunks registered into the material pipeline this session, recorded so a
  //standalone build can replay them.
  //
  //WHY THE SOURCE AND NOT JUST THE NAMES. These chunks come from siblings — a-starry-sky's
  //fog, a-water's wet band — which register at load time through
  //MaterialExtensions.register(injectionPoint, glsl, source). A dist build does not
  //necessarily load those siblings, so a list of names would name chunks nobody can produce.
  //Carrying the GLSL means the build is self-describing: whatever patched the editor's
  //materials can patch the shipped ones.
  //
  //NOTHING CONSUMES THIS YET. It is recorded now so the shape is frozen and the deferred
  //object slice is "replay these before the first ObjectMaterial.adopt()" rather than
  //"invent a format". A build with no siblings loaded records an empty array, correctly.
  function extensionChunks(director){
    var ME = director && director.materialExtensions;
    if(!ME || !ME.chunks) return [];
    var out = [];
    try {
      Object.keys(ME.chunks).forEach(function(point){
        (ME.chunks[point] || []).forEach(function(c){
          out.push({point: point, source: c.source || 'unknown', glsl: c.glsl || ''});
        });
      });
    } catch(e){ return []; }
    return out;
  }

  //Pure pieces exposed for Node tests (planning + manifest shaping touch no DOM).
  B._planFiles = planFiles;
  B._distIndexHtml = indexHtml;
  B._distRuntimeScripts = RUNTIME_JS;
  B._distRuntimeJs = RUNTIME_JS;
  //Shipped but not tagged (workers). check-compile resolves RUNTIME_JS against the source
  //tree and against the generated script tags; these belong to the first check only.
  B._distRuntimeCopy = RUNTIME_COPY;
  //Exposed for check-compile: the pool once dropped CONCURRENCY-1 files per phase while
  //reporting a complete build, so "every planned job ran exactly once" is now a test, not
  //an assumption. See the comment on pool().
  B._pool = pool;
  B._distConcurrency = CONCURRENCY;
  //The objects fold. Pure over (layer store, sidecar) — no DOM, no network — so the whole
  //"does a build actually carry the placed objects" question is testable in Node.
  B._objectSceneJson = objectSceneJson;

  function b64utf8(str){
    //btoa is latin1-only; a world name with an accent in it would throw.
    var bytes = new TextEncoder().encode(str), bin = '';
    for(var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
})();
