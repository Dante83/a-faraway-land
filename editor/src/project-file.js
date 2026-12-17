//project-file — the .aland manifest: the thing you open.
//
//Until now a "project" was a directory and nothing more. map.json, layers.json and the
//four asset manifests each carried their own private version field, nothing tied them
//together, nothing recorded what format the set as a whole was in, and there was no file
//on disk you could point at and say "that is the project". This is that file.
//
//  <projectRoot>/<name>/<name>.aland
//
//The FOLDER is the container and the manifest lives inside it, next to the sidecars it
//names — the .xcodeproj/.sln shape. Opening it means opening the folder around it.
//
//WHAT IS IN IT, and why it isn't everything:
//
//  in  — identity, formatVersion, and the settings that have no other home (water,
//        insolation), plus a small session cursor. All of it is O(100 bytes) and read
//        on every boot.
//  out — layers.json (op logs grow unboundedly with painting; inlining them would
//        rewrite the whole manifest on every flush and make grep/diff on it useless),
//        the binaries (assets/*.bin, tiles, GLBs, audio — base64 in JSON costs 33% and
//        a full re-encode per save), and map.json, which stays separate because it is
//        the RUNTIME contract: a baked world must load without any editor concept of a
//        project existing at all.
//
//The manifest is the index and the settings. The folder is the container.
//
//THE MAGIC TAG is the first key so `head -2` and `grep -rl A-LAND-PROJECT` both find a
//project without parsing anything.
//
//FORMAT VERSIONING is an integer with a migration chain, following the precedent in
//layer-bridge's _migrateHeightEncoding: upgrade in memory, then persist once so the
//migration is not re-derived on every boot. A manifest from the FUTURE is refused
//rather than guessed at — silently half-reading a newer project is how you corrupt it.
//
//LEGACY projects (a folder with map.json but no .aland) open normally: a manifest is
//synthesized in memory and written on first save. That makes hand-copying a folder in
//a supported way to add a project.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;

  var MAGIC = 'A-LAND-PROJECT';
  var CURRENT_VERSION = 1;
  var EXT = '.aland';

  //The settings sections the manifest owns, each with the global localStorage key it
  //replaces. Those keys were NOT per-project, so since multi-project landed they bled
  //between worlds: set sea level to 12 m in one world, open another, inherit 12 m.
  //They are read once more here to seed a project that has never had a manifest, then
  //never written again.
  var SETTING_SEEDS = {
    water:      'aland.water.settings',
    insolation: 'aland.insolation.settings'
  };

  B.MANIFEST_MAGIC = MAGIC;
  B.MANIFEST_VERSION = CURRENT_VERSION;
  B.MANIFEST_EXT = EXT;

  B.manifestName = function(){ return B.projectId + EXT; };
  B.manifestPath = function(){ return B.projectPath(B.manifestName()); };
  B.manifestUrl  = function(){ return B.projectUrl(B.manifestName()); };

  //--- shape ------------------------------------------------------------------

  function emptyManifest(name){
    var now = Date.now();
    var doc = {};
    //Insertion order is the on-disk key order (JSON.stringify preserves it), so the
    //magic tag lands on line 2 where a human or a grep will see it first.
    doc.__aland__ = MAGIC;
    doc.formatVersion = CURRENT_VERSION;
    doc.name = name || B.projectId;
    doc.created = now;
    doc.modified = now;
    doc.app = { schema: null, editor: (window.ALand && window.ALand.VERSION) || null };
    doc.world = { map: 'map.json' };
    doc.sidecars = {
      layers:  'layers.json',
      assets:  'assets.json',
      objects: 'objects.json',
      sounds:  'sounds.json',
      ambience: 'ambience.json',
      masks:   'masks.json',
      cookies: 'cookies.json',
      brushTips: 'brush-tips.json'
    };
    doc.settings = {};
    doc.session = {};
    //Bake bookkeeping. `heightSrc` maps "<lod>/<x>_<y>" → 1 when tiles/height-src holds a
    //write-once pristine copy of that height tile, 0 when there was nothing on disk to
    //preserve. Bake & Export composites into tiles/height, so without this record a later
    //bake would treat its own output as pristine and re-apply every delta on top of it.
    doc.baked = { heightSrc: {} };
    return doc;
  }

  //Is this parsed JSON actually one of ours? Checked before anything reads it, so a
  //stray .aland from another tool is refused rather than half-applied.
  B.isManifest = function(doc){
    return !!doc && typeof doc === 'object' && doc.__aland__ === MAGIC;
  };

  //--- migrations -------------------------------------------------------------
  //MIGRATIONS[n] upgrades a doc at formatVersion n to n+1, in place. Add one per
  //breaking shape change and bump CURRENT_VERSION; never edit an existing entry.
  var MIGRATIONS = {
    //1 → 2 goes here when the shape first breaks.
  };

  B.upgradeManifest = function(doc){
    if(!B.isManifest(doc)) return null;
    var v = doc.formatVersion;
    if(typeof v !== 'number' || !isFinite(v) || v < 1){
      console.warn('[a-faraway-land editor] .aland has no usable formatVersion; treating it as ' + CURRENT_VERSION);
      doc.formatVersion = CURRENT_VERSION;
      return { doc: doc, changed: true };
    }
    if(v > CURRENT_VERSION){
      //Refuse rather than guess. Reading a newer project with older code is how you
      //silently drop the fields you don't understand and then write the loss back.
      throw new Error('this project was written by a newer version of the editor ' +
                      '(format ' + v + ', this build reads ' + CURRENT_VERSION + ')');
    }
    var changed = false;
    while(doc.formatVersion < CURRENT_VERSION){
      var step = MIGRATIONS[doc.formatVersion];
      if(!step) throw new Error('no migration from .aland format ' + doc.formatVersion);
      step(doc);
      doc.formatVersion++;
      changed = true;
    }
    //Fill in anything a valid older doc may simply not have had.
    var blank = emptyManifest(doc.name);
    ['app', 'world', 'sidecars', 'settings', 'session', 'baked'].forEach(function(k){
      if(!doc[k] || typeof doc[k] !== 'object'){ doc[k] = blank[k]; changed = true; }
    });
    return { doc: doc, changed: changed };
  };

  //A project that predates the manifest: map.json exists, nothing ties it together.
  //Seed the settings from the global localStorage keys they used to live in, ONCE, so
  //the first open of a migrated project keeps the sea level the user last set.
  B.synthesizeManifest = function(mapJson){
    var doc = emptyManifest(B.projectId);
    doc.app.schema = (mapJson && mapJson.version) || null;
    Object.keys(SETTING_SEEDS).forEach(function(section){
      var raw = null;
      try { raw = window.localStorage.getItem(SETTING_SEEDS[section]); } catch(e){}
      if(!raw) return;
      var parsed = null;
      try { parsed = JSON.parse(raw); } catch(e){ return; }
      if(parsed && typeof parsed === 'object'){
        doc.settings[section] = parsed;
        console.info('[a-faraway-land editor] seeded ' + section + ' settings into ' + B.manifestName() +
                     ' from the old global key ' + SETTING_SEEDS[section] +
                     ' (they used to leak between projects)');
      }
    });
    return doc;
  };

  //--- in-memory state --------------------------------------------------------
  //Settings readers (B.waterSettings and friends) are synchronous and can be called
  //before boot finishes, so there is always a manifest in memory — an empty one until
  //the real load resolves.
  B._manifest = emptyManifest();
  B._manifestLoaded = false;

  B.manifest = function(){ return B._manifest; };

  //Load <id>.aland. Missing (404) is NOT an error — it means a legacy or brand-new
  //project, and one gets synthesized. Anything else is surfaced, because a manifest
  //that exists but cannot be read must not silently present as an empty project.
  B.loadManifest = function(mapJson){
    return fetch(B.manifestUrl())
      .then(function(r){
        if(r.status === 404) return null;
        if(!r.ok) throw new Error('HTTP ' + r.status + ' reading ' + B.manifestName());
        return r.text();
      })
      .then(function(text){
        if(text == null){
          B._manifest = B.synthesizeManifest(mapJson);
          B._manifestLoaded = true;
          B._manifestLegacy = true;
          console.info('[a-faraway-land editor] no ' + B.manifestName() + ' — synthesized one (written on first save)');
          return B._manifest;
        }
        var doc;
        try { doc = JSON.parse(text); }
        catch(e){ throw new Error(B.manifestName() + ' is not valid JSON: ' + e.message); }
        if(!B.isManifest(doc)){
          throw new Error(B.manifestName() + ' is missing the ' + MAGIC + ' tag — not an a-faraway-land project file');
        }
        var up = B.upgradeManifest(doc);
        B._manifest = up.doc;
        B._manifestLoaded = true;
        B._manifestLegacy = false;
        if(up.changed){
          console.info('[a-faraway-land editor] upgraded ' + B.manifestName() + ' to format ' + CURRENT_VERSION);
          B.saveManifest();
        }
        return B._manifest;
      });
  };

  //Persist. Coalesced: settings changes arrive in bursts (a slider drag ends in several
  //writes) and each one is a whole-file POST.
  var pending = null, inFlight = null;

  B.saveManifest = function(){
    B._manifest.modified = Date.now();
    if(inFlight){
      //A write is already going out; queue exactly one more behind it rather than
      //stacking a POST per keystroke.
      if(!pending) pending = inFlight.then(function(){ pending = null; return B.saveManifest(); },
                                           function(){ pending = null; return B.saveManifest(); });
      return pending;
    }
    if(!B._postFile || !B._jsonToBase64) return Promise.resolve(false);
    inFlight = B._postFile(B.manifestPath(), B._jsonToBase64(B._manifest))
      .then(function(){ inFlight = null; B._manifestLegacy = false; return true; })
      ['catch'](function(err){
        inFlight = null;
        console.error('[a-faraway-land editor] failed to write ' + B.manifestName() + ':', err);
        return false;
      });
    return inFlight;
  };

  //--- settings accessors -----------------------------------------------------
  //The replacement for the global localStorage keys. Read is synchronous off the
  //in-memory doc; write persists.

  B.projectSettings = function(section){
    var s = B._manifest.settings || (B._manifest.settings = {});
    return s[section] || {};
  };

  B.setProjectSettings = function(section, value){
    var s = B._manifest.settings || (B._manifest.settings = {});
    s[section] = value || {};
    return B.saveManifest();
  };

  //The project's display name ("Island Sholes Redux"): the editor's tab title, the loading
  //screen, a build's <title>. Only the .aland's `name` — the folder and the file keep the id,
  //so renaming never moves anything on disk. Empty falls back to the id.
  B.projectName = function(){ return (B._manifest && B._manifest.name) || B.projectId || ''; };
  B.setProjectName = function(name){
    B._manifest.name = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || B.projectId;
    return B.saveManifest();
  };

  //The loading screen's preview image (settings.loading.image, project-relative). Compile
  //copies it into dist/ and mounts it in index.html — runtime/components/aland-loader.js.
  //`base64` + `ext` writes a new file under a fresh name (so no cache ever serves the old
  //one at the same path); null clears it. The old file stays on disk, unreferenced.
  B.loadingImage = function(){ return B.projectSettings('loading').image || null; };
  B.setLoadingImage = function(base64, ext){
    if(!base64) return B.setProjectSettings('loading', {});
    if(!B._postFile) return Promise.reject(new Error('no editor write bridge'));
    var rel = 'loading/cover-' + Date.now().toString(36) + '.' + ext;
    return B._postFile(B.projectPath(rel), base64)
      .then(function(){ return B.setProjectSettings('loading', {image: rel}); });
  };

  //How Compile Land ships textures (settings.compression.textures): 'off' | 'small' | 'balanced' |
  //'quality'. Chosen in New Project, changed in Project Properties; an object can override it in its
  //Configure pane (config.textureCompression). Terrain materials always follow this one: each of
  //their map types is ONE texture-array file, which holds one format. What the levels trade, in
  //download size against picture, is in editor/scripts/bake-ktx2.mjs (MODES); the UI's ⓘ says the
  //same in words. A project that never chose takes TEXTURE_COMPRESSION_DEFAULT.
  B.TEXTURE_COMPRESSION = ['off', 'small', 'balanced', 'quality'];
  B.TEXTURE_COMPRESSION_DEFAULT = 'balanced';
  B.textureCompression = function(){
    var m = B.projectSettings('compression').textures;
    return B.TEXTURE_COMPRESSION.indexOf(m) >= 0 ? m : B.TEXTURE_COMPRESSION_DEFAULT;
  };
  B.setTextureCompression = function(mode){
    if(B.TEXTURE_COMPRESSION.indexOf(mode) < 0) return Promise.reject(new Error('unknown texture compression ' + mode));
    var cur = B.projectSettings('compression');
    return B.setProjectSettings('compression', Object.assign({}, cur, {textures: mode}));
  };

  //"Encrypt object files" (settings.encryption): Compile Land stores every model and object texture
  //the build ships encrypted, and objects.json carries the per-asset keys the runtime decrypts them
  //with (editor/scripts/asset-crypto.mjs says what that does and does not protect against). `key` is
  //32 random bytes, base64, made the first time the setting is switched on and KEPT when it is
  //switched off: the same key means a recompile writes the same bytes, so returning visitors keep
  //their cache. It lives only here; a build ships keys derived from it, never the key itself.
  B.assetEncryption = function(){
    var e = B.projectSettings('encryption');
    return {on: e.on === true && typeof e.key === 'string' && e.key.length > 0, key: e.key || null};
  };
  B.setAssetEncryption = function(on){
    var cur = B.projectSettings('encryption');
    var key = cur.key;
    if(on && !key){
      if(!(window.crypto && crypto.getRandomValues)) return Promise.reject(new Error('this browser has no secure random source'));
      var b = crypto.getRandomValues(new Uint8Array(32)), s = '';
      for(var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
      key = btoa(s);
    }
    return B.setProjectSettings('encryption', key ? {on: !!on, key: key} : {});
  };

  //The loading screen's "supports a-loveable-avatar" badge (settings.visitors.badge). OFF unless the
  //author turns it on: it is a promise to visitors, so it is never made by default.
  B.visitors = function(){ return {badge: B.projectSettings('visitors').badge === true}; };
  B.setVisitors = function(v){ return B.setProjectSettings('visitors', v && v.badge ? {badge: true} : {}); };

  //Terms of use + credits on the loading screen (settings.legal). `terms` is plain text,
  //`agree` makes Enter wait for a ticked "I agree", `credits` lists the credited assets the
  //build ships (each asset's own config.credit / material.credit — see compile.js creditsFor)
  //followed by `extra`, lines typed in by hand for people no library knows about.
  //The loader remembers an agreement in one cookie holding the terms' SHA-256 (aland-loader.js), so
  //editing the terms asks every visitor again.
  B.legal = function(){
    var s = B.projectSettings('legal');
    //Credits default to ON: attribution is an obligation, and a world whose assets carry credit
    //data should not ship without them just because nobody found the switch. Only an explicit
    //off (stored as `credits: false`) hides them.
    return {terms: s.terms || '', agree: !!s.agree, credits: s.credits !== false,
            extra: Array.isArray(s.extra) ? s.extra.slice() : []};
  };
  B.setLegal = function(v){
    v = v || {};
    var terms = String(v.terms || '').replace(/\r\n?/g, '\n').trim().slice(0, 20000);
    var out = {};
    if(terms) out.terms = terms;
    if(terms && v.agree) out.agree = true;
    if(!v.credits) out.credits = false;   //on is the default; only an explicit off is stored
    //Hand-written credit lines ({what, author, url}); empty rows are dropped. Kept even while
    //credits are hidden, so switching them off and on again loses nothing.
    var clip = function(x, n){ return String(x || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n); };
    var extra = (Array.isArray(v.extra) ? v.extra : []).map(function(r){
      return {what: clip(r && r.what, 200), author: clip(r && r.author, 200), url: clip(r && r.url, 500)};
    }).filter(function(r){ return r.what || r.author || r.url; }).slice(0, 200);
    if(extra.length) out.extra = extra;
    return B.setProjectSettings('legal', out);
  };

  //Small named cursors (undo position, active layer) that belong with the project but
  //are too small to deserve a file.
  B.projectSession = function(key){
    var s = B._manifest.session || (B._manifest.session = {});
    return key == null ? s : s[key];
  };

  B.setProjectSession = function(key, value){
    var s = B._manifest.session || (B._manifest.session = {});
    if(value === undefined) delete s[key]; else s[key] = value;
    return B.saveManifest();
  };

  //--- map.json hygiene -------------------------------------------------------
  //The runtime decorates its in-memory mapJson with bookkeeping (materials gain a
  //_sources cache once their textures resolve). Three call sites persist the WHOLE
  //mapJson object, so that bookkeeping has already reached disk: every material in
  //examples/test-world/map.json was found carrying an empty "_sources": {} in all four
  //materials — runtime state that had already reached disk.
  //
  //Harmless today, but it is runtime state in a file validated as a contract, and
  //ALand.core.validateMap warns about top-level fields it does not recognise. Strip
  //every underscore-prefixed key on the way out — the convention is already "underscore
  //means internal", so this needs no per-field allowlist to maintain.
  B.cleanMapJson = function(mapJson){
    //`materialArrays` describes a BUILD's baked KTX2 textures (compile.js bakeMaterialArrays) and
    //is only ever right for the dist/ it was written into. A project carrying one (a dist map.json
    //copied back over the project's) would load the editor read-only from stale files; never save it.
    if(mapJson && mapJson.materialArrays){
      mapJson = Object.assign({}, mapJson);
      delete mapJson.materialArrays;
    }
    return (function strip(v){
      if(Array.isArray(v)) return v.map(strip);
      if(v && typeof v === 'object'){
        var out = {};
        Object.keys(v).forEach(function(k){
          if(k.charAt(0) === '_') return;
          out[k] = strip(v[k]);
        });
        return out;
      }
      return v;
    })(mapJson);
  };

  //The one way to persist map.json. Takes the director so every caller writes to the
  //map that director actually loaded, and strips runtime state on the way.
  B.writeMapJson = function(director){
    var d = director || B.director;
    if(!d || !d.mapJson) return Promise.resolve(false);
    if(!B._postFile || !B._jsonToBase64 || !d.mapUrl) return Promise.resolve(false);
    var path = B.writePathFromUrl(d.mapUrl);
    if(!path) return Promise.resolve(false);
    //Keep the manifest's record of the schema version honest.
    if(B._manifest && B._manifest.app) B._manifest.app.schema = d.mapJson.version || null;
    //THE SUN, on every map write. It used to live only in B._sun — session memory, never
    //saved — so a compiled build shipped a scene with no light in it at all and rendered
    //black; the editor looked fine because bridge.js authors #aland-sun by hand. Stamping it
    //here rather than in one exporter means every writer captures it and none can forget.
    //
    //The AUTHORED state, not the evaluated one: six numbers that SunCycle.evaluate() turns
    //back into a direction, a colour and a brightness. Saving the derived values instead
    //would freeze the sun at export time and make the runtime unable to move it.
    if(B.getSun){
      var s = B.getSun(), sun = {}, keys = ALand.core.SunCycle.DEFAULTS;
      for(var k in keys) if(keys.hasOwnProperty(k)) sun[k] = s[k];
      d.mapJson.sun = sun;
    }
    return B._postFile(path, B._jsonToBase64(B.cleanMapJson(d.mapJson))).then(function(){ return true; });
  };
})();
