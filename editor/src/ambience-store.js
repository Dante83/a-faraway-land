//ambience-store — B.ambience, the editor's playlist + stream library.
//
//The thin bridge over ALand.runtime.AmbienceLibrary, exactly as B.sounds wraps SoundLibrary:
//the pure library owns the shape and the rules, this owns the subscribe/notify plumbing React
//needs and the two things a pure module cannot do — mint a SoundLibrary clip for a stream,
//and tell the layer stack that a colour changed.
//
//UNLIKE B.soundFolders, this store PERSISTS (save.js → ambience.json). Session-only folders
//are survivable for a scratch import list; they are not survivable for a library you file a
//world's whole soundscape into.
//
//Classic ES5, loaded after bridge.js (needs B.sounds) and before layer-bridge.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var NS = (window.ALand && ALand.runtime) ? ALand.runtime.AmbienceLibrary : null;

  B.ambience = {
    _lib: null,
    _subs: [],

    _get: function(){
      if(!this._lib && NS){
        this._lib = new NS();
        var self = this;
        this._lib.onChanged = function(){ self._emit(); };
      }
      return this._lib;
    },
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },

    subscribe: function(fn){
      this._get(); this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },

    //--- reads -----------------------------------------------------------------
    getPlaylists: function(){ var l = this._get(); return l ? l.getPlaylists() : []; },
    getStreams:   function(){ var l = this._get(); return l ? l.getStreams()   : []; },
    getFolders:   function(){ var l = this._get(); return l ? l.getFolders()   : []; },
    getPlaylist:  function(id){ var l = this._get(); return l ? l.getPlaylist(id) : null; },
    getStream:    function(id){ var l = this._get(); return l ? l.getStream(id)   : null; },
    resolve:      function(playlistId, streamId){ var l = this._get(); return l ? l.resolve(playlistId, streamId) : null; },

    //What a BED LAYER plays, resolved from its params. The one place that knows a layer
    //carries two mutually-exclusive ids, so nothing downstream has to.
    forLayer: function(layer){
      var p = layer && layer.bed && layer.bed.params;
      return p ? this.resolve(p.playlistId, p.streamId) : null;
    },

    //--- playlists -------------------------------------------------------------
    createPlaylist: function(spec){ var l = this._get(); return l ? l.createPlaylist(spec) : null; },
    duplicatePlaylist: function(id){ var l = this._get(); return l ? l.duplicatePlaylist(id) : null; },
    //A colour/mode/track change repaints the overlay and re-exports the soundscape, so nudge
    //both. _bump() is enough for React; _refreshAmbience re-rasterizes the draped overlay.
    updatePlaylist: function(id, patch){
      var l = this._get(); if(!l) return null;
      var r = l.updatePlaylist(id, patch);
      this._touch(patch);
      return r;
    },
    removePlaylist: function(id){
      var l = this._get(); if(!l) return false;
      var r = l.removePlaylist(id);
      if(r){ this._unassign('playlistId', id); this._touch({ color: 1 }); }
      return r;
    },

    //--- streams ---------------------------------------------------------------
    //A stream entry OWNS a SoundLibrary clip — that clip is what the export points at, and
    //what audition plays. Minting it here (rather than in the pure library) is the whole
    //reason this wrapper exists.
    createStream: function(spec){
      var l = this._get(); if(!l) return null;
      spec = spec || {};
      var s = l.createStream(spec);
      if(s) this._syncAsset(s);
      return s;
    },
    updateStream: function(id, patch){
      var l = this._get(); if(!l) return null;
      var r = l.updateStream(id, patch);
      if(r) this._syncAsset(r);
      this._touch(patch);
      return r;
    },
    removeStream: function(id){
      var l = this._get(); if(!l) return false;
      var s = l.getStream(id);
      //Drop the owned clip too. It exists only to back this entry — leaving it behind would
      //litter the sound browser with orphan radio stations nothing references.
      if(s && s.assetId && B.sounds && B.sounds.remove) { try { B.sounds.remove(s.assetId); } catch(e){} }
      var r = l.removeStream(id);
      if(r){ this._unassign('streamId', id); this._touch({ color: 1 }); }
      return r;
    },

    //Keep the owned clip's url/name/relay in step with the entry. Creates it on first need,
    //so a stream authored before B.sounds was ready still gets one.
    _syncAsset: function(s){
      if(!B.sounds) return;
      if(!s.url){ return; }                       //nothing to point a clip at yet
      var a = s.assetId && B.sounds.getAsset ? B.sounds.getAsset(s.assetId) : null;
      if(!a){
        a = B.sounds.addStream ? B.sounds.addStream({ name: s.name, url: s.url }) : null;
        if(!a) return;
        s.assetId = a.id;
      }
      a.name = s.name;
      a.url  = s.url;
      if(B.sounds.setConfig) B.sounds.setConfig(a.id, { stream: true, proxy: s.relay || undefined });
    },

    //A clip was deleted from the sound library: drop every track that named it. Called by
    //B.sounds.remove — a playlist holding a dead assetId exports one track shorter with
    //nothing to say why, and the author's next question is "where did my forest go".
    //Streams are left alone: their clip is OWNED by the entry and is only ever removed
    //through removeStream, which takes the entry with it.
    dropAsset: function(assetId){
      var l = this._get(); if(!l) return 0;
      var n = 0;
      l.getPlaylists().forEach(function(p){
        var keep = p.tracks.filter(function(t){ return t.assetId !== assetId; });
        if(keep.length !== p.tracks.length){ n += p.tracks.length - keep.length; l.updatePlaylist(p.id, { tracks: keep }); }
      });
      if(n) this._touch({});
      return n;
    },

    //--- folders ---------------------------------------------------------------
    createFolder: function(name){ var l = this._get(); return l ? l.createFolder(name) : null; },
    renameFolder: function(id, name){ var l = this._get(); return l ? l.renameFolder(id, name) : false; },
    deleteFolder: function(id){ var l = this._get(); return l ? l.deleteFolder(id) : false; },

    //--- assignment ------------------------------------------------------------
    //Point a bed layer at a playlist or a stream. Clears the other id, because a bed plays
    //exactly one thing (Layer.normalizeBedParams enforces it too, but doing it here keeps
    //the intent readable at the call site).
    assign: function(layerId, kind, entryId){
      if(!B.layers || !B.layers.setBedParams) return false;
      var patch = kind === 'stream' ? { streamId: entryId, playlistId: null }
                                    : { playlistId: entryId, streamId: null };
      B.layers.setBedParams(layerId, patch);
      if(B._refreshAmbience) B._refreshAmbience();
      return true;
    },

    //A deleted entry must not leave layers pointing at a ghost — they'd paint in the fallback
    //hue and export silence, with nothing saying why.
    _unassign: function(field, id){
      if(!B.layers || !B.layers._stack || !B.layers._stack.layers) return;
      var layers = B.layers._stack.layers, touched = false;
      for(var i = 0; i < layers.length; i++){
        var p = layers[i].bed && layers[i].bed.params;
        if(p && p[field] === id){ p[field] = null; touched = true; }
      }
      if(touched && B.layers._bump) B.layers._bump();
    },

    //Colour, name and track edits all change something drawn or exported. Only a colour
    //change needs the (more expensive) overlay re-rasterize.
    _touch: function(patch){
      if(patch && patch.color !== undefined && B._refreshAmbience) B._refreshAmbience();
      if(B._refreshSounds) B._refreshSounds();
    },

    //--- endless-audio descriptors ---------------------------------------------
    //Which clips a track has asked to synthesise, as [{ assetId, kind }]. The export and the
    //analysis queue both read this rather than walking playlists themselves, so "what needs
    //analysing" has exactly one definition.
    synthRefs: function(){
      var l = this._get(); if(!l) return [];
      var seen = {}, out = [];
      l.getPlaylists().forEach(function(p){
        p.tracks.forEach(function(t){
          if(!t.synth || t.synth === 'none') return;
          var key = t.assetId + ':' + t.synth;
          if(seen[key]) return;
          seen[key] = 1;
          out.push({ assetId: t.assetId, kind: t.synth });
        });
      });
      return out;
    },

    //--- persistence -----------------------------------------------------------
    serialize: function(){ var l = this._get(); return l ? l.serialize() : { version: '1', playlists: [], streams: [], folders: [] }; },
    load: function(doc){
      var l = this._get(); if(!l) return;
      l.load(doc);
      //Reviving a project's streams must re-point them at their clips: loadSounds restores
      //the clip by id, and _syncAsset re-creates any that went missing.
      var self = this;
      l.getStreams().forEach(function(s){ self._syncAsset(s); });
    }
  };

  //--- endless-audio analysis cache ----------------------------------------------------------
  //
  //Analysing a clip is seconds of arithmetic over the whole recording, so it happens ONCE,
  //when an author first asks for it, and the result is cached and persisted. A track set back
  //to None keeps its descriptor — flicking between modes to compare should not re-analyse.
  //
  //Keyed assetId + kind: the same clip can be a grain graph in one bed and a statistical
  //texture in another, and the two descriptors are unrelated.
  B.textures = {
    _cache: {},          //'assetId:kind' → { desc } | { pending } | { failed }
    _subs: [],

    subscribe: function(fn){
      this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },

    key: function(assetId, kind){ return assetId + ':' + kind; },

    //null when absent or still running — the caller falls back to plain looping, which is the
    //right degradation while a texture is being computed.
    get: function(assetId, kind){
      var c = this._cache[this.key(assetId, kind)];
      return (c && c.desc) ? c.desc : null;
    },
    status: function(assetId, kind){
      var c = this._cache[this.key(assetId, kind)];
      if(!c) return 'absent';
      if(c.pending) return 'analysing';
      if(c.failed) return 'failed';
      return 'ready';
    },

    //Analyse on demand. Resolves to the descriptor (or null). Decoding rides audition's
    //shared buffer cache, so a clip previewed in the panel is not fetched twice.
    analyse: function(assetId, kind){
      var self = this, key = this.key(assetId, kind);
      var c = this._cache[key];
      if(c && c.desc) return Promise.resolve(c.desc);
      if(c && c.promise) return c.promise;
      var TA = ALand.runtime.TextureAnalysis, A = B.audition;
      if(!TA || !A || !A.preloadClip) return Promise.resolve(null);

      var slot = this._cache[key] = { pending: true };
      slot.promise = new Promise(function(resolve){
        //Wait for the decode. preloadClip returns the buffer when it is already cached and
        //kicks the fetch otherwise; poll rather than plumb a second callback path through
        //audition's cache, since this runs at most once per clip per mode.
        var tries = 0;
        (function wait(){
          var buf = A.preloadClip(assetId);
          if(buf){
            var desc = null;
            try { desc = TA.analyse(kind, buf); }
            catch(e){ console.warn('[a-faraway-land] texture analysis failed:', assetId, kind, e); }
            self._cache[key] = desc ? { desc: desc } : { failed: true };
            self._emit();
            resolve(desc);
            return;
          }
          if(++tries > 400){                //~40 s: the clip is not coming
            self._cache[key] = { failed: true };
            self._emit();
            resolve(null);
            return;
          }
          setTimeout(wait, 100);
        })();
      });
      this._emit();
      return slot.promise;
    },

    //Make sure every clip a playlist asked to synthesise has been analysed. Called after a
    //playlist edit and before export.
    ensureAll: function(){
      var self = this;
      var refs = (B.ambience && B.ambience.synthRefs) ? B.ambience.synthRefs() : [];
      return Promise.all(refs.map(function(r){ return self.analyse(r.assetId, r.kind); }));
    },

    //Persisted as one entry per descriptor. Grain tables are base64 (TextureAnalysis.serialize)
    //so a 20k-grain graph is ~160 kB rather than the ~700 kB a decimal array would cost.
    serialize: function(){
      var TA = ALand.runtime.TextureAnalysis, out = [];
      for(var k in this._cache){
        if(!this._cache.hasOwnProperty(k)) continue;
        var c = this._cache[k];
        if(!c.desc) continue;
        var parts = k.split(':');
        out.push({ assetId: parts[0], kind: parts[1], desc: TA.serialize(c.desc) });
      }
      return { version: '1', textures: out };
    },
    load: function(doc){
      var TA = ALand.runtime.TextureAnalysis;
      this._cache = {};
      var list = (doc && doc.textures) || [];
      for(var i = 0; i < list.length; i++){
        var e = list[i];
        if(!e || !e.assetId || !e.desc) continue;
        try { this._cache[this.key(e.assetId, e.kind)] = { desc: TA.deserialize(e.desc) }; }
        catch(err){ /* a corrupt entry re-analyses on next use rather than breaking the load */ }
      }
      this._emit();
    }
  };

})();
