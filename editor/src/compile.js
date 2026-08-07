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
    'core/version.js', 'core/schema.js', 'core/tile-math.js', 'core/mip-generator.js',
    'core/material-extensions.js', 'core/acoustics.js', 'core/movement.js', 'core/lights.js',
    'core/csm.js',
    'runtime/shading/shaders.js', 'runtime/shading/TerrainMaterial.js',
    'runtime/shading/MaterialLibrary.js', 'runtime/shading/ObjectMaterial.js',
    'runtime/terrain/TerrainSunCSM.js',
    'runtime/geometry/CDLODPatch.js',
    'runtime/streaming/HeightmapDecoder.js', 'runtime/streaming/SplatmapDecoder.js',
    'runtime/streaming/TileCache.js', 'runtime/streaming/TileStreamer.js',
    'runtime/streaming/PngDecode.js', 'runtime/streaming/WaterReader.js',
    'runtime/streaming/LightReader.js',
    'runtime/terrain/NavmeshTileExport.js', 'runtime/terrain/NavmeshQueryCore.js',
    'runtime/terrain/ImpressionField.js',
    'runtime/director/NavmeshRuntime.js', 'runtime/director/TerrainDirector.js',
    'runtime/components/land-terrain.js', 'runtime/components/aland-fly-controls.js',
    'runtime/primitives/a-land-terrain.js'
  ];

  //--- map.json for a shipped build ---------------------------------------------------------
  //Composes over cleanMapJson (which strips runtime `_` bookkeeping and is the SAVE path —
  //left alone deliberately, so the two cannot drift into each other).
  B.distMapJson = function(mapJson, buildId){
    var m = B.cleanMapJson(mapJson);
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
  function pool(jobs, n, fn, onDone){
    return new Promise(function(resolve){
      var i = 0, active = 0, done = 0, failed = [];
      if(!jobs.length) return resolve({done: 0, failed: failed});
      function next(){
        while(active < n && i < jobs.length){
          var job = jobs[i++];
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
      }
      next();
    });
  }

  //--- file plumbing -------------------------------------------------------------------------
  function distPath(rel){ return B.projectPath('dist/' + rel); }

  //Copy one project-relative file into dist/. fetch → base64 → POST. `optional` files that
  //404 are simply absent from the build rather than an error (a material with no height map).
  function copyFile(rel, optional){
    return fetch(B.projectUrl(rel)).then(function(r){
      if(!r.ok){
        if(optional) return false;
        throw new Error(rel + ' → HTTP ' + r.status);
      }
      return r.blob().then(blobToBase64).then(function(b64){
        return B._postFile(distPath(rel), b64);
      }).then(function(){ return true; });
    });
  }

  //Copy a repo file (the runtime JS) into dist/lib/.
  function copyRuntime(rel){
    return fetch('/src/js/' + rel).then(function(r){
      if(!r.ok) throw new Error('src/js/' + rel + ' → HTTP ' + r.status);
      return r.blob().then(blobToBase64);
    }).then(function(b64){ return B._postFile(distPath('lib/' + rel), b64); });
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

    //Materials: whichever texture slots each material actually declares.
    var mats = [];
    (mapJson.materials || []).forEach(function(m){
      ['albedo', 'normal', 'orm', 'height'].forEach(function(slot){
        if(typeof m[slot] === 'string' && m[slot] && m[slot].indexOf('data:') !== 0) mats.push(m[slot]);
      });
    });
    if(mats.length) phases.push({name: 'materials', files: dedupe(mats), dense: true});

    //Assets named by the sidecar manifests. Objects move to the folder-per-asset layout that
    //the LOD slice will need (dist only — authoring keeps the flat objects/<id>.glb), so
    //`lods[0]` becomes real data instead of the dead one-entry stub it is today.
    var objs = [], remap = {};
    ((sidecars.objects && sidecars.objects.assets) || []).forEach(function(a){
      if(!a || !a.file) return;
      var from = 'objects/' + a.file, to = 'objects/' + a.id + '/lod0.glb';
      objs.push(from); remap[from] = to;
    });
    if(objs.length) phases.push({name: 'objects', files: objs, remap: remap, dense: true});

    var snds = [];
    ((sidecars.sounds && sidecars.sounds.assets) || []).forEach(function(a){
      if(a && a.file) snds.push('sounds/' + a.file);
    });
    if(snds.length) phases.push({name: 'sounds', files: snds, dense: true});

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
    var loose = ['soundscape.json', 'soundscape-probes.bin', 'navmesh.json',
                 'navmesh-surfaces.bin', 'lighting-probes.bin', 'lights.json'];
    phases.push({name: 'sidecars', files: loose, optional: true, dense: false});

    phases.push({name: 'lib', files: RUNTIME_JS.slice(), runtime: true, dense: true});
    return phases;
  }

  //The `wrote`-style index for a sparse source, wherever its exporter parked it.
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
  function indexHtml(name, features){
    var tags = RUNTIME_JS.map(function(f){ return '    <script src="./lib/' + f + '"></script>'; }).join('\n');
    return [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
      '    <title>' + esc(name) + '</title>',
      '    <style>html, body { margin: 0; height: 100%; overflow: hidden; }</style>',
      '',
      '    <!-- A-Frame from CDN. Everything below is served from this folder, so the build',
      '         works from any static host and any subdirectory. -->',
      '    <script src="https://aframe.io/releases/1.7.0/aframe.min.js"></script>',
      '',
      tags,
      '  </head>',
      '  <body>',
      '    <a-scene light="defaultLightsEnabled: false"',
      '             shadow="type: pcfsoft"',
      '             renderer="antialias: true; sortTransparentObjects: true; toneMapping: ACESFilmic; exposure: 1">',
      '      <a-land-terrain src="./map.json"></a-land-terrain>',
      '      <a-camera position="0 120 0"',
      '                wasd-controls="acceleration: 200"',
      '                aland-fly-controls="speed: 120"',
      '                look-controls="reverseMouseDrag: true"></a-camera>',
      '    </a-scene>',
      '  </body>',
      '</html>',
      ''
    ].join('\n');
  }
  function esc(s){
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  //--- the compile ------------------------------------------------------------------------------
  //opts: { onProgress(done, total, phase), resume: bool }
  //Returns Promise<dist.json>.
  B.compile = function(director, opts){
    opts = opts || {};
    director = director || B.director;
    if(!director || !director.mapJson) return Promise.reject(new Error('no project loaded'));
    if(!B._postFile) return Promise.reject(new Error('compile needs the editor write bridge'));

    var t0 = Date.now();
    var buildId = Date.now().toString(36);
    var name = (B._manifest && B._manifest.name) || B.projectId || 'world';
    var mapJson = director.mapJson;
    var ledger = null, phases = null;

    //Sidecars name the assets to copy; navmesh.json carries its own tile index.
    return Promise.all([
      loadJson('objects.json'), loadJson('sounds.json'),
      loadJson('cookies.json'), loadJson('navmesh.json'),
      loadJson('soundscape.json')
    ]).then(function(side){
      var sidecars = {objects: side[0], sounds: side[1], cookies: side[2], soundscape: side[4]};
      B._distNavIndex = (side[3] && side[3].tiles && side[3].tiles.wrote) || null;
      phases = planFiles(mapJson, sidecars);

      var total = phases.reduce(function(n, p){ return n + p.files.length; }, 0);
      ledger = {
        version: 1, buildId: buildId, builtAt: Date.now(), world: name,
        map: 'map.json', runtime: {dir: 'lib', scripts: RUNTIME_JS.slice()},
        phases: phases.map(function(p){ return {name: p.name, total: p.files.length, done: 0}; }),
        cursor: null, missing: [], total: total,
        //Which subsystems this build actually contains. index.html and any future loader
        //branch on these, so a world with no water never pays for the water reader.
        features: {
          water:   !!(mapJson.sources && mapJson.sources.waterLevel),
          navmesh: !!(mapJson.physics),
          lighting: !!(mapJson.lighting),
          sound:   !!side[0] || !!side[1],
          //Reserved: nothing populates these yet, and index.html must not claim otherwise.
          objects: false, objectLOD: false, imposters: false, textureLOD: false
        },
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
      return B._postFile(distPath('map.json'), B._jsonToBase64(B.distMapJson(mapJson, buildId)));
    }).then(function(){
      return B._postFile(distPath('index.html'), b64utf8(indexHtml(name, ledger.features)));
    }).then(function(){
      var done = 0;
      var chain = Promise.resolve();
      phases.forEach(function(ph, pi){
        chain = chain.then(function(){
          return pool(ph.files, CONCURRENCY, function(rel){
            if(ph.runtime) return copyRuntime(rel);
            var dest = (ph.remap && ph.remap[rel]) || rel;
            return copyOne(rel, dest, ph.optional);
          }, function(d){
            done++;
            if(opts.onProgress) opts.onProgress(done, ledger.total, ph.name);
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
            if(res.failed.length && ph.dense){
              console.warn('[a-land compile] ' + ph.name + ': ' + res.failed.length +
                           ' of ' + ph.files.length + ' files could not be copied — see dist.json.missing');
            }
          });
        });
      });
      return chain;
    }).then(function(){
      ledger.cursor = null;
      ledger.ms = Date.now() - t0;
      return B._postFile(distPath('dist.json'), B._jsonToBase64(ledger)).then(function(){
        var bad = ledger.missing.length;
        console.log('[a-land compile] ' + name + ' → dist/ · ' + ledger.total + ' files · ' +
                    (ledger.ms / 1000).toFixed(1) + 's · build ' + buildId +
                    (bad ? ' · ' + bad + ' MISSING (see dist.json)' : ''));
        if(!ledger.features.lighting){
          console.log('[a-land compile] no lighting block in map.json — this build ships ' +
                      'unlit terrain. Run Bake & Export first if that is not what you wanted.');
        }
        return ledger;
      });
    });
  };

  //Copy with an optional destination rename (objects/<id>.glb → objects/<id>/lod0.glb).
  function copyOne(rel, dest, optional){
    if(rel === dest) return copyFile(rel, optional);
    return fetch(B.projectUrl(rel)).then(function(r){
      if(!r.ok){ if(optional) return false; throw new Error(rel + ' → HTTP ' + r.status); }
      return r.blob().then(blobToBase64).then(function(b64){
        return B._postFile(distPath(dest), b64);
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
  B._distRuntimeJs = RUNTIME_JS;

  function b64utf8(str){
    //btoa is latin1-only; a world name with an accent in it would throw.
    var bytes = new TextEncoder().encode(str), bin = '';
    for(var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
})();
