//bridge/libraries.js — Asset libraries: material folders, objects (folders, groups, path kits), sounds, spot cookies.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._waitForDirector = _waitForDirector;

  //--- Material folders (editor-side organization) ----------------------------
  //Folders are an editor concept (the runtime material only stores a `folder` id). The list
  //of folders lives here so empty folders persist for the session. Disk persistence (into
  //project.json) is a later pass. React subscribes for live nav updates.
  B.materialFolders = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getFolders: function(){ return this.list.slice(); },
    createFolder: function(name){
      var id = 'fld_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Folder ' + this._seq) });
      this._emit();
      return id;
    },
    renameFolder: function(id, name){
      var f = this.list.find(function(x){ return x.id === id; });
      if(f){ f.name = name; this._emit(); }
    },
    //Deleting a folder unfiles its materials (folder → null) rather than deleting them.
    deleteFolder: function(id){
      var d = B.director, lib = d && d.materialLibrary;
      if(lib && lib.materials) lib.materials.forEach(function(m){ if(m.folder === id) m.folder = null; });
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
      if(B.onChange) B.onChange();
    }
  };

  //Live "material ball" preview + stats for the New Material editor. Decodes the picked
  //files, renders a lit PBR sphere, and estimates GPU memory (maps are stored uncompressed
  //RGBA in the DataArrayTextures, so bytes ≈ maps × W×H×4 at the library resolution).
  //Returns Promise<{ preview, maps, megabytes, width, height, channels }>.
  B.renderMaterialPreview = function(files, opts){
    files = files || {}; opts = opts || {};
    return Promise.all([
      P._decodeImageFile(files.albedo), P._decodeImageFile(files.normal),
      P._decodeImageFile(files.orm),    P._decodeImageFile(files.height || files.displacement),
      P._decodeImageFile(files.emissive)
    ]).then(function(imgs){
      var images = { albedo: imgs[0], normal: imgs[1], orm: imgs[2], height: imgs[3], emissive: imgs[4] };
      var channels = { albedo: !!imgs[0], normal: !!imgs[1], orm: !!imgs[2], height: !!imgs[3], emissive: !!imgs[4] };
      var maps = 0; for(var k in channels) if(channels[k]) maps++;
      //VRAM estimate = sum over the ASSIGNED maps of their own W×H×4 (uncompressed RGBA, as
      //uploaded to the GPU). Varies with what you assign and at what resolution; max source
      //resolution is reported separately. (Unassigned channels get cheap neutral fills.)
      var bytes = 0, maxRes = 0;
      imgs.forEach(function(img){
        if(!img) return;
        var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
        bytes += iw * ih * 4; if(iw > maxRes) maxRes = iw;
      });
      var megabytes = bytes / (1024 * 1024);
      var preview = null;
      try { preview = ALand.runtime.MaterialLibrary.renderPreview(images, { normalFlipY: !!opts.normalFlipY }); }
      catch(err){ console.warn('[a-faraway-land editor] material preview failed:', err); }
      return { preview: preview, maps: maps, megabytes: megabytes, width: maxRes, height: maxRes, channels: channels };
    });
  };

  //Live, INTERACTIVE material-ball viewport (drag to orbit, scroll to zoom) for the New
  //Material editor. Owns one persistent MaterialPreview instance (its own canvas); React
  //mounts it into a container while Configure is open and feeds it maps via update(). Unlike
  //renderMaterialPreview (a one-shot PNG), this stays live so the user can inspect the ball.
  B.materialPreview = {
    _inst: null,
    _get: function(){
      if(!this._inst && ALand.runtime && ALand.runtime.MaterialPreview){
        try { this._inst = new ALand.runtime.MaterialPreview(); }
        catch(e){ console.warn('[a-faraway-land editor] MaterialPreview init failed:', e); }
      }
      return this._inst;
    },
    mount:     function(el){ var p = this._get(); if(p) p.mount(el); },
    unmount:   function(){ if(this._inst) this._inst.unmount(); },
    resetView: function(){ if(this._inst) this._inst.resetView(); },
    //Decode the picked files, swap the sphere's maps, and return the same stats shape as
    //renderMaterialPreview (minus the PNG): { maps, megabytes, width, height, channels }. When
    //opts.baseIndex is set (Edit mode), the material's retained source maps fill any slot the
    //user hasn't re-picked, so the ball shows the real material — not a grey shell.
    update: function(files, opts){
      files = files || {}; opts = opts || {};
      var self = this;
      return Promise.all([
        P._decodeImageFile(files.albedo), P._decodeImageFile(files.normal),
        P._decodeImageFile(files.orm),    P._decodeImageFile(files.height || files.displacement),
        P._decodeImageFile(files.emissive)
      ]).then(function(imgs){
        var base = {};
        if(opts.baseIndex != null){
          var d = B.director, lib = d && d.materialLibrary;
          var m = lib && lib.materials && lib.materials[opts.baseIndex];
          if(m && m._sources) base = m._sources;
        }
        var images = {
          albedo: imgs[0] || base.albedo || null, normal: imgs[1] || base.normal || null,
          orm: imgs[2] || base.orm || null, height: imgs[3] || base.height || null,
          emissive: imgs[4] || base.emissive || null
        };
        var channels = { albedo: !!images.albedo, normal: !!images.normal, orm: !!images.orm, height: !!images.height, emissive: !!images.emissive };
        var maps = 0; for(var k in channels) if(channels[k]) maps++;
        var bytes = 0, maxRes = 0;
        [images.albedo, images.normal, images.orm, images.height, images.emissive].forEach(function(img){
          if(!img) return;
          var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
          bytes += iw * ih * 4; if(iw > maxRes) maxRes = iw;
        });
        var p = self._get(); if(p) p.setMaps(images, { normalFlipY: !!opts.normalFlipY });
        return { maps: maps, megabytes: bytes / (1024 * 1024), width: maxRes, height: maxRes, channels: channels };
      });
    }
  };

  //--- Object asset library (browse + import) ---------------------------------
  //Lazily constructs an ObjectLibrary on first use (it owns its own offscreen thumbnail
  //renderer, so it needs no director). React reads getAssets() + sets onAssetsChanged to
  //re-render the Asset Browser. Placement/scatter rendering is a later pass.
  //After any material edit: re-sync placed instances (assigning an albedo with alpha re-runs the
  //cutout check, which can flip `occlusion` to foliage) AND kick the Configure preview.
  //
  //THE PREVIEW IS ON-DEMAND — it only redraws when its own `_dirty` flag is set, which nothing
  //outside it can trip. Mutating the borrowed scene's materials is invisible to it, so without
  //this the preview keeps showing the frame it drew before the texture landed and assigning a
  //map looks like it did nothing at all.
  function _afterMaterialEdit(){
    if(B._refreshObjects) B._refreshObjects();
    var p = B.objectPreview;
    if(p && p.invalidate) p.invalidate();
  }

  B.objects = {
    _lib: null,
    _subs: [],
    _get: function(){
      if(!this._lib){
        this._lib = new ALand.runtime.ObjectLibrary();
        var slot = this;
        this._lib.onAssetsChanged = function(){
          slot._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} });
        };
      }
      return this._lib;
    },
    //React: subscribe(force) → unsubscribe(). Multiple views (leftrail picker, Asset
    //panel) can listen at once, unlike a single callback slot.
    subscribe: function(fn){
      this._get(); this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getAssets:   function(){ return this._get().getAssets(); },
    //Resolve one asset by id (placement/rendering looks assets up by the id stored on instances).
    getAsset:    function(id){ var a = this._get().getAssets(); for(var i = 0; i < a.length; i++) if(a[i].id === id) return a[i]; return null; },
    importFiles: function(fileList, opts){ return this._get().importFiles(fileList, opts); },
    //Goes through _afterMaterialEdit for the same reason the Materials tab does: setConfig can
    //REACH THE MATERIALS (an alpha change re-runs the cutout policy over the asset's scenes), and
    //the materials are shared by reference with the preview's borrowed scene. Without the
    //invalidate the preview keeps showing its last frame and the Transparency controls look dead
    //— which is exactly how they behaved before they applied live at all.
    setConfig:   function(id, patch){ var r = this._get().setConfig(id, patch); _afterMaterialEdit(); return r; },
    setFolder:   function(id, folderId){ return this._get().setFolder(id, folderId); },
    analyzeSplit:function(id){ return this._get().analyzeSplit(id); },
    splitAsset:  function(id, spec){ return this._get().splitAsset(id, spec); },
    loadColliderMesh: function(id, file, cb){ return this._get().loadColliderMesh(id, file, cb); },
    countMeshTris: function(file, cb){ return this._get().countMeshTris(file, cb); },
    //Attaching a LOD level changes what renders, so re-sync placed instances after it lands.
    loadLodMesh: function(id, files, cb){
      var self = this;
      return this._get().loadLodMesh(id, files, function(n){
        if(B._refreshObjects) B._refreshObjects();
        if(cb) cb(n);
      });
    },
    clearLodMeshes: function(id){ var r = this._get().clearLodMeshes(id); if(B._refreshObjects) B._refreshObjects(); return r; },
    //Hand-assigned PBR maps per material slot. The materials themselves are shared by reference
    //with ObjectInstancer's protos, so the assignment is already visible in the viewport by the
    //time these return — the re-sync is for the knock-on config changes (assigning an albedo with
    //alpha re-runs the cutout check, which can flip `occlusion` to foliage).
    materialSlots: function(id, level){ return this._get().materialSlots(id, level); },
    levelCount: function(id){ return this._get().levelCount(id); },
    setMaterialTexture: function(id, level, matKey, channel, file, cb){
      return this._get().setMaterialTexture(id, level, matKey, channel, file, function(ok){
        _afterMaterialEdit();
        if(cb) cb(ok);
      });
    },
    clearMaterialTexture: function(id, level, matKey, channel){
      var r = this._get().clearMaterialTexture(id, level, matKey, channel);
      _afterMaterialEdit();
      return r;
    },
    setMaterialParam: function(id, level, matKey, key, value){
      var r = this._get().setMaterialParam(id, level, matKey, key, value);
      _afterMaterialEdit();
      return r;
    },
    //Remove an asset AND clean up references: drop it from every group's members and from any
    //single-asset palette entries (group-resolution already skips dead ids at draw time, but the
    //UI shouldn't show ghosts). Then re-sync so placed instances of it disappear.
    remove:      function(id){
      var r = this._get().removeAsset(id);
      if(B.objectGroups) B.objectGroups.pruneAsset(id);
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        var touched = false;
        B.layers._stack.layers.forEach(function(l){
          var pal = l && l.objects && l.objects.palette; if(!pal) return;
          for(var i = pal.length - 1; i >= 0; i--){ if(pal[i].assetId === id){ pal.splice(i, 1); touched = true; } }
        });
        if(touched && B.layers._bump) B.layers._bump();
      }
      if(B._refreshObjects) B._refreshObjects();
      return r;
    }
  };

  //--- Sound clip library (browse + import) -----------------------------------
  //Sibling of B.objects for audio clips (emitters reference clips by id). Lazily constructs
  //a SoundLibrary (owns its own decode/thumbnail path, no director). React reads getAssets()
  //+ subscribes for re-render, exactly like the object browser. The full import/browse UI is
  //Claude Design's; this is the store + bridge it binds to. Exposed on ASSET_KINDS.sound.
  B.sounds = {
    _lib: null,
    _subs: [],
    _get: function(){
      if(!this._lib){
        this._lib = new ALand.runtime.SoundLibrary();
        var slot = this;
        this._lib.onAssetsChanged = function(){
          slot._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} });
        };
      }
      return this._lib;
    },
    subscribe: function(fn){
      this._get(); this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getAssets:   function(){ return this._get().getAssets(); },
    getAsset:    function(id){ return this._get().getAsset(id); },
    importFiles: function(fileList, opts){ return this._get().importFiles(fileList, opts); },
    //Config edits (gain/range/loop) can change how already-placed emitters export/play, so
    //re-sync the emitter renderer if it's wired.
    setConfig:   function(id, patch){
      var lib = this._get(), r = lib.setConfig(id, patch), c = (lib.getAsset(id) || {}).config;
      if(B._refreshSounds) B._refreshSounds();
      //Saved before the clip was measured: its gain follows as soon as the measurement lands.
      if(c && c.targetLufs != null && !c.levels) this.measureLevels(id);
      return r;
    },
    //Loudness + peak of a clip, for its target level (see SoundLibrary.measureLevels).
    measureLevels: function(id, cb){
      this._get().measureLevels(id, function(levels){
        var a = B.sounds.getAsset(id);
        if(levels && a && a.config && a.config.targetLufs != null && B._refreshSounds) B._refreshSounds();
        if(cb) cb(levels);
      });
    },
    setFolder:   function(id, folderId){ return this._get().setFolder(id, folderId); },
    //Audition: play a clip once at its own loudness, or at `gain` (stops any prior preview).
    preview:     function(id, onEnd, gain){ return this._get().preview(id, onEnd, gain); },
    setPreviewGain: function(gain){ return this._get().setPreviewGain(gain); },
    stopPreview: function(){ return this._get().stopPreview(); },
    //Add a live stream (internet radio / any open-ended URL) as a clip. Point, line and
    //listener emitters can all reference it — the stream-ness lives on the ASSET.
    addStream: function(spec){
      var a = this._get().addStream(spec);
      if(a && B._refreshSounds) B._refreshSounds();
      return a;
    },
    //Range-ring calibration (pure; see SoundLibrary.audibleRadius).
    audibleRadius: function(id, volumeTrim){
      var a = this._get().getAsset(id);
      return a ? ALand.runtime.SoundLibrary.audibleRadius(a.config, volumeTrim) : 0;
    },
    //Remove a clip AND drop it from any emitter that references it, then re-sync.
    remove:      function(id){
      var r = this._get().removeAsset(id);
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        var touched = false;
        B.layers._stack.layers.forEach(function(l){
          var inst = l && l.sound && l.sound.instances; if(!inst) return;
          for(var i = inst.length - 1; i >= 0; i--){ if(inst[i].assetId === id){ inst.splice(i, 1); touched = true; } }
        });
        if(touched && B.layers._bump) B.layers._bump();
      }
      //…and from any PLAYLIST that names it. A dangling assetId is not a loud failure: the
      //export just skips the track, so a playlist quietly gets shorter and the region it
      //plays over quietly changes character, with nothing anywhere saying a clip was deleted.
      if(B.ambience && B.ambience.dropAsset) B.ambience.dropAsset(id);
      if(B._refreshSounds) B._refreshSounds();
      return r;
    }
  };

  //Sound-clip folders (parity with B.objectFolders). Persisted in sounds.json by save.js.
  B.soundFolders = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getFolders: function(){ return this.list.slice(); },
    createFolder: function(name){
      var id = 'sfld_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Folder ' + this._seq) });
      this._emit();
      return id;
    },
    renameFolder: function(id, name){
      var f = this.list.find(function(x){ return x.id === id; });
      if(f){ f.name = name; this._emit(); }
    },
    deleteFolder: function(id){
      var assets = B.sounds.getAssets();
      assets.forEach(function(a){ if(a.folder === id) B.sounds.setFolder(a.id, null); });
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
    }
  };

  //--- Spot-cookie library (projection textures for spot lights) ---------------
  //The image sibling of B.sounds — small enough to live inline (no runtime library class):
  //an asset is one decoded image; the thumbnail IS the image. Spot lights reference cookies
  //by id (spot.cookieId); LightInstancer resolves them to THREE textures via getTexture.
  //Exposed on ASSET_KINDS.cookie so the shared browse-first modal serves imports.
  B.cookies = {
    _assets: [],
    _seq: 1,
    _subs: [],
    _tex: {},
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){
      this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getAssets: function(){ return this._assets.slice(); },
    getAsset: function(id){ for(var i = 0; i < this._assets.length; i++) if(this._assets[i].id === id) return this._assets[i]; return null; },
    //Merge config onto a cookie (today only `credit`, from its Configure pane). Saved in cookies.json.
    setConfig: function(id, patch){
      var a = this.getAsset(id);
      if(!a) return;
      var c = a.config || (a.config = {});
      for(var k in patch) if(patch.hasOwnProperty(k)) c[k] = patch[k];
      this._emit();
      if(B.onChange) B.onChange();   //unsaved — cookies.json carries it
    },
    //Add one image blob under a FIXED id (reload path) or a fresh one (import path). The
    //object URL doubles as the thumbnail; decode fills width/height and re-syncs lights so
    //an already-placed spot picks its cookie up the moment the image lands.
    _add: function(id, name, blob, extra){
      var self = this;
      var a = { id: id, name: name, file: blob, thumbnail: null, width: 0, height: 0 };
      if(extra) for(var k in extra) if(extra.hasOwnProperty(k) && a[k] == null) a[k] = extra[k];
      this._assets.push(a);
      this._emit();
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function(){
        a.width = img.naturalWidth; a.height = img.naturalHeight;
        a.thumbnail = url; a._img = img;
        self._emit();
        if(B._refreshLights) B._refreshLights();
      };
      img.onerror = function(){ a._failed = true; URL.revokeObjectURL(url); self._emit(); };
      img.src = url;
      return a;
    },
    importFiles: function(fileList){
      var files = Array.prototype.slice.call(fileList || []);
      for(var i = 0; i < files.length; i++){
        var f = files[i];
        if(!/^image\//.test(f.type || '') && !/\.(png|jpe?g|webp|gif)$/i.test(f.name || '')) continue;
        var id = 'cookie-' + (this._seq++) + '-' + ((Math.random() * 1e6) | 0);
        this._add(id, (f.name || 'cookie').replace(/\.[^.]+$/, ''), f);
      }
      return Promise.resolve(files.length);
    },
    //THREE texture for a cookie id, cached. Null until the image decodes (the decode's
    //_refreshLights re-sync picks it up) or when THREE isn't up yet.
    getTexture: function(id){
      if(!id || !window.THREE) return null;
      if(this._tex[id]) return this._tex[id];
      var a = this.getAsset(id);
      if(!a || !a._img) return null;
      var t = new THREE.Texture(a._img);
      if(THREE.SRGBColorSpace) t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.needsUpdate = true;
      this._tex[id] = t;
      return t;
    },
    //Remove a cookie AND clear it from any spot that projects it, then re-sync.
    remove: function(id){
      for(var i = this._assets.length - 1; i >= 0; i--) if(this._assets[i].id === id) this._assets.splice(i, 1);
      if(this._tex[id]){ try { this._tex[id].dispose(); } catch(e){} delete this._tex[id]; }
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        var touched = false;
        B.layers._stack.layers.forEach(function(l){
          var inst = l && l.lighting && l.lighting.instances; if(!inst) return;
          for(var j = 0; j < inst.length; j++){
            if(inst[j].spot && inst[j].spot.cookieId === id){ inst[j].spot.cookieId = null; touched = true; }
          }
        });
        if(touched && B.layers._bump) B.layers._bump();
      }
      this._emit();
      if(B._refreshLights) B._refreshLights();
      return true;
    }
  };

  //Object folders (parity with B.materialFolders). Deleting a folder unfiles its objects
  //rather than deleting them. Persisted in objects.json alongside groups and pathKits —
  //see save.js — because each asset already stored its `folder` id, so a session-only list
  //left every foldered asset pointing at nothing after a reopen.
  B.objectFolders = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getFolders: function(){ return this.list.slice(); },
    createFolder: function(name){
      var id = 'ofld_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Folder ' + this._seq), collision: 'auto' });
      this._emit();
      return id;
    },
    //A folder's COLLISION rule — 'auto' | 'solid' | 'phantom' — the default for every asset in it
    //that has not picked its own (config.collides). Read live through ObjectLibrary.folderRule,
    //so it applies to what is already placed on the next collision query; the navmesh's object
    //blockers pick it up on the next bake.
    collisionOf: function(id){
      var f = this.list.find(function(x){ return x.id === id; });
      return (f && f.collision) || 'auto';
    },
    setCollision: function(id, rule){
      var f = this.list.find(function(x){ return x.id === id; });
      if(!f || ['auto', 'solid', 'phantom'].indexOf(rule) < 0) return;
      f.collision = rule;
      this._emit();
      if(B.objects && B.objects._get) B.objects._get()._changed();   //inspector read-outs, instancer
    },
    renameFolder: function(id, name){
      var f = this.list.find(function(x){ return x.id === id; });
      if(f){ f.name = name; this._emit(); }
    },
    deleteFolder: function(id){
      var assets = B.objects.getAssets();
      assets.forEach(function(a){ if(a.folder === id) B.objects.setFolder(a.id, null); });
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
    }
  };

  if(window.ALand && ALand.runtime && ALand.runtime.ObjectLibrary){
    ALand.runtime.ObjectLibrary.folderRule = function(folderId){ return B.objectFolders.collisionOf(folderId); };
  }

  //Object GROUPS — reusable named asset-sets (a bag of assetIds). A group can be added to a
  //layer's scatter palette as a SINGLE entry; when drawn it resolves to a random member, so one
  //palette slot stands in for "any tree". Groups never render directly. Mirrors B.objectFolders;
  //persisted in objects.json (see save.js). list = [{ id, name, assetIds:[...] }].
  B.objectGroups = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getGroups: function(){ return this.list.slice(); },
    getGroup:  function(id){ return this.list.find(function(x){ return x.id === id; }) || null; },
    createGroup: function(name, assetIds){
      var id = 'ogrp_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Group ' + this._seq), assetIds: (assetIds || []).slice() });
      this._emit();
      return id;
    },
    renameGroup: function(id, name){
      var g = this.getGroup(id);
      if(g){ g.name = name; this._emit(); }
    },
    setGroupMembers: function(id, assetIds){
      var g = this.getGroup(id);
      if(g){ g.assetIds = (assetIds || []).slice(); this._emit(); }
    },
    //Strip a now-deleted asset from every group's member list (called when an asset is removed
    //from the library, so groups don't reference dead ids).
    pruneAsset: function(assetId){
      var changed = false;
      this.list.forEach(function(g){
        var n = g.assetIds.length;
        g.assetIds = g.assetIds.filter(function(x){ return x !== assetId; });
        if(g.assetIds.length !== n) changed = true;
      });
      if(changed) this._emit();
    },
    deleteGroup: function(id){
      this.list = this.list.filter(function(x){ return x.id !== id; });
      //Strip the group from every layer palette so no entry dangles.
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        B.layers._stack.layers.forEach(function(l){
          var pal = l && l.objects && l.objects.palette;
          if(!pal) return;
          for(var i = pal.length - 1; i >= 0; i--){ if(pal[i].groupId === id) pal.splice(i, 1); }
        });
        if(B.layers._bump) B.layers._bump();
      }
      this._emit();
    }
  };

  //SAVED LINKED OBJECTS — a linked object (Objects ▸ Link) saved to the library so it can be
  //placed again, here or after a reload. A STAMP, not a live reference: placing one files fresh
  //ordinary instances under a new linkId, and editing or deleting the saved entry never touches
  //what was already placed. Persisted in objects.json beside groups and kits.
  //list = [{ id:'lset_N', name, parts:[{assetId, dx, dz, dyAbs?, …the instance's own fields}] }]
  //Each part's dx/dz is its offset from the linked object's centre (world axes at save time,
  //so yaw 0 = as it was saved); an Absolute-Y part keeps its height over the ground at the
  //centre (dyAbs) rather than a frozen world Y. See layer-bridge/objects.js _saveLinkedSet.
  B.linkedSets = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    isSetId: function(id){ return typeof id === 'string' && id.indexOf('lset_') === 0; },
    getSets: function(){ return this.list.slice(); },
    getSet:  function(id){ return this.list.find(function(x){ return x.id === id; }) || null; },
    //An entry may also carry `lights`: [{part, dx, dz, h, light}] — lights that were attached to
    //its parts (layer-bridge _saveLinkedSet); placing it with Single hangs copies on the new parts.
    //`srcLinkId`: the placed linked object it was made from (Link saves it here automatically),
    //so saving that same linked object again updates this entry instead of adding another.
    add: function(name, parts, srcLinkId){
      var id = 'lset_' + (this._seq++);
      var e = { id: id, name: name || ('Linked object ' + (this._seq - 1)), parts: parts || [] };
      if(srcLinkId != null) e.srcLinkId = srcLinkId;
      this.list.push(e);
      this._emit();
      return id;
    },
    update: function(id, parts, name){
      var s = this.getSet(id); if(!s) return null;
      s.parts = parts || []; if(name) s.name = name;
      this._emit();
      return id;
    },
    forLink: function(linkId){
      if(linkId == null) return null;
      return this.list.find(function(x){ return x.srcLinkId === linkId; }) || null;
    },
    rename: function(id, name){ var s = this.getSet(id); if(s && name){ s.name = name; this._emit(); } },
    //Placed copies (and Line/Path runs, which carry their own copy of the parts) are untouched;
    //only palettes that offer it for NEW runs lose the entry.
    remove: function(id){
      this.list = this.list.filter(function(x){ return x.id !== id; });
      if(B.layers && B.layers.prunePaletteSet) B.layers.prunePaletteSet(id);
      this._emit();
    }
  };

  //PATH KITS — the Paths chunk's mesh sets. A kit differs from an object group in KIND, not
  //just shape: its pieces CHAIN — they lay end-to-end along a route's arc length (repeat
  //pieces tile the run; optional start/end pieces cap it), authored with their length along
  //local +Z so yaw-to-tangent lines them up. Per-state slots (surface today; stairs/bridge
  //pieces join in round 2 — `role` is already open-ended for it). Persisted in objects.json
  //next to groups. list = [{ id, name, pieces:[{assetId, role:'repeat'|'start'|'end', weight}], gapM }].
  B.pathKits = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getKits: function(){ return this.list.slice(); },
    getKit:  function(id){ return this.list.find(function(x){ return x.id === id; }) || null; },
    createKit: function(name, pieces, gapM){
      var id = 'kit_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Kit ' + this._seq), pieces: (pieces || []).slice(), gapM: gapM || 0 });
      this._emit();
      return id;
    },
    renameKit: function(id, name){ var k = this.getKit(id); if(k){ k.name = name; this._emit(); } },
    setPieces: function(id, pieces){ var k = this.getKit(id); if(k){ k.pieces = (pieces || []).slice(); this._emit(); } },
    setGap: function(id, gapM){ var k = this.getKit(id); if(k){ k.gapM = gapM || 0; this._emit(); } },
    pruneAsset: function(assetId){
      var changed = false;
      this.list.forEach(function(k){
        var n = k.pieces.length;
        k.pieces = k.pieces.filter(function(p){ return p.assetId !== assetId; });
        if(k.pieces.length !== n) changed = true;
      });
      if(changed) this._emit();
    },
    deleteKit: function(id){
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
    }
  };

  //Live, INTERACTIVE object viewport (drag to orbit, scroll to zoom, play clips) for the
  //object browser's preview pane. Owns one persistent ObjectPreview instance; React mounts
  //it while the browser is open and points it at the selected asset via setObject(id).
  B.objectPreview = {
    _inst: null,
    _get: function(){
      if(!this._inst && ALand.runtime && ALand.runtime.ObjectPreview){
        try { this._inst = new ALand.runtime.ObjectPreview(); }
        catch(e){ console.warn('[a-faraway-land editor] ObjectPreview init failed:', e); }
      }
      return this._inst;
    },
    mount:     function(el){ var p = this._get(); if(p) p.mount(el); },
    unmount:   function(){ if(this._inst) this._inst.unmount(); },
    resetView: function(){ if(this._inst) this._inst.resetView(); },
    _asset:    function(id){ var a = B.objects.getAssets(); for(var i = 0; i < a.length; i++) if(a[i].id === id) return a[i]; return null; },
    setObject: function(id){ var p = this._get(); if(p) p.setObject(this._asset(id)); },
    setUpAxis: function(axis){ if(this._inst) this._inst.setUpAxis(axis); },
    setCollider: function(id){ var p = this._get(); var a = this._asset(id); if(p) p.setCollider(a && a._colliderScene); },
    clearCollider: function(){ if(this._inst) this._inst.clearCollider(); },
    clips:     function(id){ var a = this._asset(id); return (a && a.animations) || []; },
    playClip:  function(i){ if(this._inst) this._inst.playClip(i); },
    pause:     function(){ if(this._inst) this._inst.pause(); },
    resume:    function(){ if(this._inst) this._inst.resume(); },
    //Buoyancy tab (BuoyancyPreview): the box collider over a see-through model, at its waterline.
    //`onChange({size, offset})` fires while a corner/face handle is dragged.
    setBuoyancy:     function(st, onChange){ var p = this._get(); if(p && p.setBuoyancy) p.setBuoyancy(st, onChange); },
    clearBuoyancy:   function(){ if(this._inst && this._inst.clearBuoyancy) this._inst.clearBuoyancy(); },
    setBuoyancyWind: function(on, speed){ if(this._inst && this._inst.setBuoyancyWind) this._inst.setBuoyancyWind(on, speed); },
    //Collision tab (CollisionPreview): the shape ObjectPhysics would build under a DRAFT config,
    //tinted green (carries) / red (blocks). `st` = {cfg, scale, sel, onSelect}; `onChange(patch)`
    //fires with a config patch ({colliderParts} or {colliderRadiusM}) while a handle is dragged.
    //Returns describe()'s answer.
    setCollision:     function(id, st, onChange){ var p = this._get(); return (p && p.setCollision) ? p.setCollision(Object.assign({ asset: this._asset(id) }, st), onChange) : null; },
    clearCollision:   function(){ if(this._inst && this._inst.clearCollision) this._inst.clearCollision(); },
    collisionStats:   function(){ return (this._inst && this._inst.collisionStats) ? this._inst.collisionStats() : null; },
    //Gizmo mode 'size' | 'rotate' (R over the preview flips it too; st.onMode hears that).
    setCollisionMode: function(m){ if(this._inst && this._inst.setCollisionMode) this._inst.setCollisionMode(m); },
    //X-ray: true = nothing hides anything; false (default) = the model hides what is behind / inside it.
    setCollisionXray: function(on){ if(this._inst && this._inst.setCollisionXray) this._inst.setCollisionXray(on); },
    //Look square-on at the selected deck's span (or the model's longer plan axis).
    collisionSideView: function(){ if(this._inst && this._inst.collisionSideView) this._inst.collisionSideView(); },
    //Generate primitives off the render mesh: method 'box' | 'hull' | 'pieces' (V-HACD) | 'deck'
    //(a bridge's curved walking surface) | 'branches' (capsules along a tree's limbs). `opts` per
    //method (ObjectPhysics.generate). Resolves to a colliderParts list (maybe with .info), or null.
    generateCollision: function(id, cfg, method, detail, opts){
      var PH = ALand.runtime.ObjectPhysics;
      return (PH && PH.generate) ? PH.generate(this._asset(id), cfg, method, detail, opts) : Promise.resolve(null);
    },
    //Redraw once. Needed by anything that changes the BORROWED scene from outside the preview
    //(hand-assigned material maps), which the preview's on-demand tick cannot notice by itself.
    //No-op before the preview is constructed — there is nothing showing a stale frame yet.
    invalidate: function(){ if(this._inst && this._inst.invalidate) this._inst.invalidate(); }
  };

  function _waitForDirector(){
    var land = B._scene && B._scene.querySelector('a-land-terrain');
    var cam = B._scene && B._scene.querySelector('a-camera');
    var comp = land && land.components && land.components['land-terrain'];
    if(!comp || !comp.api){ setTimeout(_waitForDirector, 50); return; }
    B.director = comp.api.getDirector();
    B.api = comp.api;   //the sibling contract surface (contacts bus, ground queries) —
                        //the nav debug capsule drives THROUGH it, proving the contract
    B.cameraEl = cam;
    B.history = new ALand.core.History(200);
    P._syncCameraControls();
    //Leave the project's DEFAULT camera fov exactly as authored — only READ it back so
    //the Camera popover can label it. (Forcing 50mm here silently narrowed the loved
    //default view; the camera now changes ONLY when the user picks a focal/projection.)
    if(B._proj){
      B.cameraProj.type = 'persp';
      //The project's own focal length, kept exact so the Camera popover's Perspective button can
      //restore it (not a hard-coded 50mm).
      B.cameraProj.defaultFocal = B._proj.currentFocal();
      B.cameraProj.focal = Math.round(B.cameraProj.defaultFocal);
      if(B.onCameraChange) B.onCameraChange();
    }
    //Apply the active view mode to each patch the INSTANT it's acquired (pooled or newly
    //built), so streaming patches don't flash the default material for a frame as you move
    //("materials seem cached and take a frame to correct"). The slow timer below stays as a
    //safety net for the one-time material-library load, which rebuilds patch materials.
    if(B.director._acquirePatch && !B.director._alandViewHook){
      B.director._alandViewHook = true;
      var _origAcquire = B.director._acquirePatch.bind(B.director);
      B.director._acquirePatch = function(){
        var p = _origAcquire();
        //Unconditional: patches POOLED while a debug view was active keep that
        //material state (wireframe on, skirts collapsed); reusing one after
        //swapping back to preview rendered a stale wireframe square until the
        //next full applyViewMode. Preview must reset it just like wire sets it.
        P._applyViewToPatch(p);
        return p;
      };
    }
    //Re-apply the view mode on a slow tick so patches whose materials get rebuilt later
    //(material-library load) inherit it too.
    if(!B._viewModeTimer){
      B._viewModeTimer = setInterval(function(){ if(B._viewMode !== 'preview') B.applyViewMode(); }, 400);
    }
    console.info('[a-faraway-land editor] director + camera ready');
    if(B.onDirectorReady) B.onDirectorReady();   //layer-bridge loads layers.json here
    if(B.onChange) B.onChange();
  }
})();
