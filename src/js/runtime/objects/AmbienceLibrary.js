//AmbienceLibrary — the project's PLAYLISTS and STREAMS.
//
//A playlist is a first-class, named, reusable asset, like a material: it has a name, a
//folder, a colour, a playback mode, an ordered list of tracks, and the situations it plays
//in. An Ambience LAYER references one by id; it does not own a loose pile of clips.
//
//That single change is what removes the old wart. Before this, "how do these sounds relate
//to each other" (Mix / Sequence) was a toggle on the LAYER — but that is a property of the
//sounds, not of the ground you painted, and it made every bed's track list unshareable. Two
//layers wanting the same forest bed had to rebuild it clip by clip.
//
//  mode: 'together' — every track plays at once, looping. A place's background.
//  mode: 'through'  — one track at a time, crossfaded. Music, or a radio station.
//
//Two layers painted over the same ground still stack and mix, because that is what layers
//do, so "several things at once" stays expressible either way.
//
//STREAMS ARE A SEPARATE LIST, not a playlist with one weird track. A live endpoint has no
//duration, cannot be reordered, scrubbed or crossfaded, and its whole authoring surface is
//"URL, relay, volume, does this survive a build" — sharing the playlist editor with it would
//mean disabling most of that editor. It shares the FOLDERS and the colour palette, because
//from the layer's point of view assigning either is the same gesture.
//
//A stream entry owns a SoundLibrary stream asset (`assetId`). That is what lets a stream
//export with no new manifest surface at all: the export resolves it to a one-track `mix`
//bed, i.e. exactly one area emitter pointing at a stream clip — a shape echo has played
//since streams landed.
//
//Pure + headless: no DOM, no Web Audio, no editor globals. The editor's B.ambience wraps it
//(editor/src/ambience-store.js) the same way B.sounds wraps SoundLibrary.

ALand.runtime = ALand.runtime || {};

(function(){

  var AL = function(){
    this.playlists = [];
    this.streams   = [];
    this.folders   = [];
    this.onChanged = null;
    this._seq = 0;
  };

  AL.MODES  = ['together', 'through'];
  AL.ORDERS = ['ordered', 'shuffle'];
  //None / statistical texture / grain graph. See TextureAnalysis + echo's core/texture.
  AL.SYNTHS = ['none', 'stat', 'grain'];

  //The curated ambience palette. Deliberately a dozen swatches named for what they are FOR,
  //not the whole spectrum: a world's soundscape map has to stay legible when a dozen regions
  //overlap semi-transparently over lit terrain, and free choice reliably produces twelve
  //saturated primaries that no longer say anything. A custom hex is still allowed — it is
  //just not the default path.
  AL.PALETTE = [
    ['Forest',   '#4f7a52'], ['Meadow',   '#8a9b4a'], ['Water',    '#3f7f96'], ['Coast',    '#4fa8a0'],
    ['Cave',     '#6b6f7a'], ['Mountain', '#7d8a99'], ['Desert',   '#c9975a'], ['Village',  '#c9a13a'],
    ['Interior', '#a97b52'], ['Ruin',     '#8a6f5a'], ['Night',    '#4a4f7a'], ['Music',    '#a15a9c']
  ];
  AL.DEFAULT_COLOR = '#7d8a99';

  function isHex(c){ return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c); }
  function clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }
  function pick(list, v, dflt){ return list.indexOf(v) >= 0 ? v : dflt; }

  //A situation gate, in the same vocabulary the emitter/light ConditionEditor already speaks,
  //so SoundscapeExport._alNormalizeCondition folds it with no new code. An EMPTY category is
  //unconstrained (not "never") — within a category values OR, across categories they AND.
  //⚠ WIND IS METRES PER SECOND. Stated here because for a while it was stated NOWHERE, and an
  //unlabelled speed is the cheapest bug in this subsystem to prevent and one of the nastiest to
  //diagnose: if an author sets a gate meaning km/h and the host feeds m/s, every wind-gated
  //sound fires in the wrong conditions and NOTHING ERRORS — the range simply never matches, or
  //always does. core/wind-field.js speaks m/s throughout and is what a host will be reading
  //(`WindField.state(t).speedMs`), so m/s it is, everywhere.
  //
  //The old defaults were 0..40 clamped to 0..200, which read as km/h — 40 is a fresh breeze and
  //200 a hurricane in those units, while in m/s 40 is already a hurricane and 200 is nothing
  //physical. They are m/s now: 20 is a gale, and the clamp at 60 is past the strongest surface
  //wind ever recorded. Safe to change because no editor UI has ever authored a wind gate, so
  //there is no data to migrate — see AL.WIND_UNIT.
  AL.WIND_UNIT = 'm/s';
  AL.WIND_MAX  = 60;

  AL.defaultCondition = function(){
    return { timeOfDay: [], weather: [], waterZone: [], windEnabled: false, windMin: 0, windMax: 20 };
  };

  AL.normalizeCondition = function(c){
    c = c || {};
    function list(v){ return (v instanceof Array) ? v.filter(function(x){ return typeof x === 'string' && x; }) : []; }
    var lo = +c.windMin || 0, hi = c.windMax != null ? +c.windMax : 20;
    if(hi < lo) hi = lo;
    return {
      timeOfDay: list(c.timeOfDay), weather: list(c.weather), waterZone: list(c.waterZone),
      windEnabled: !!c.windEnabled,
      windMin: clamp(lo, 0, AL.WIND_MAX), windMax: clamp(hi, 0, AL.WIND_MAX)   //m/s
    };
  };

  //True when this gate constrains nothing — the "Always" case. Used for the panel's summary
  //line and to avoid writing a no-op condition block into the manifest.
  AL.conditionIsEmpty = function(c){
    if(!c) return true;
    return !c.timeOfDay.length && !c.weather.length && !c.waterZone.length && !c.windEnabled;
  };

  //⚠ SEMITONES, not a playback rate. A bed's exported `pitch` field IS a playbackRate (1 =
  //unmodified, 2 = an octave up) and that meaning is frozen in the manifest — but "×1.06" is
  //not a thing anyone can author, so the panel speaks semitones and the resolution seam
  //converts. Naming the field `semitones` is what stops the two ever being confused: a rate
  //of -12 is nonsense, and a -12 stored as a rate would be a silent, unplayable track.
  AL.rateFromSemitones = function(s){ return Math.pow(2, (+s || 0) / 12); };
  AL.semitonesFromRate = function(r){ return (r > 0) ? Math.round(12 * Math.log(r) / Math.LN2) : 0; };

  AL.normalizeTrack = function(t){
    t = t || {};
    if(t.assetId == null) return null;
    var out = {
      assetId:   String(t.assetId),
      volume:    typeof t.volume === 'number' ? clamp(t.volume, 0, 2) : 1,
      semitones: typeof t.semitones === 'number' ? clamp(Math.round(t.semitones), -12, 12) : 0,
      synth:     pick(AL.SYNTHS, t.synth, 'none')
    };
    //Only meaningful for a STREAM sitting inside a `through` playlist: a radio endpoint
    //reports no duration and never fires `ended`, so without it the playlist pins on the
    //stream forever. Absent is authored intent ("just leave the radio on"), not an error.
    if(typeof t.advanceAfterSec === 'number' && t.advanceAfterSec > 0) out.advanceAfterSec = t.advanceAfterSec;
    return out;
  };

  AL.normalizePlaylist = function(p){
    p = p || {};
    var tracks = [], src = p.tracks || [];
    for(var i = 0; i < src.length; i++){ var t = AL.normalizeTrack(src[i]); if(t) tracks.push(t); }
    var gap = p.gapSec;
    if(!(gap instanceof Array) || gap.length !== 2) gap = [0, 0];
    var g0 = Math.max(0, +gap[0] || 0), g1 = Math.max(0, +gap[1] || 0);
    if(g1 < g0) g1 = g0;
    return {
      id:           String(p.id),
      name:         p.name != null ? String(p.name) : 'Playlist',
      folder:       p.folder != null ? String(p.folder) : null,
      color:        isHex(p.color) ? p.color.toLowerCase() : AL.DEFAULT_COLOR,
      mode:         pick(AL.MODES, p.mode, 'together'),
      order:        pick(AL.ORDERS, p.order, 'ordered'),
      crossfadeSec: typeof p.crossfadeSec === 'number' && p.crossfadeSec >= 0 ? p.crossfadeSec : 4,
      gapSec:       [g0, g1],
      acoustics:    !!p.acoustics,
      condition:    AL.normalizeCondition(p.condition),
      tracks:       tracks
    };
  };

  AL.normalizeStream = function(s){
    s = s || {};
    return {
      id:        String(s.id),
      name:      s.name != null ? String(s.name) : 'Stream',
      folder:    s.folder != null ? String(s.folder) : null,
      color:     isHex(s.color) ? s.color.toLowerCase() : AL.DEFAULT_COLOR,
      url:       s.url != null ? String(s.url) : '',
      relay:     s.relay != null ? String(s.relay) : '',
      volume:    typeof s.volume === 'number' ? clamp(s.volume, 0, 2) : 1,
      //The SoundLibrary clip this entry owns. Null until the store creates one (the pure
      //library cannot — it has no import path); the export skips a stream without it.
      assetId:   s.assetId != null ? String(s.assetId) : null,
      acoustics: !!s.acoustics,
      condition: AL.normalizeCondition(s.condition)
    };
  };

  AL.prototype._changed = function(){ if(this.onChanged) this.onChanged(); };
  AL.prototype._nextId = function(prefix){ return prefix + '-' + (++this._seq); };

  AL.prototype.getPlaylists = function(){ return this.playlists; };
  AL.prototype.getStreams   = function(){ return this.streams; };
  AL.prototype.getFolders   = function(){ return this.folders; };

  AL.prototype.getPlaylist = function(id){
    for(var i = 0; i < this.playlists.length; i++) if(this.playlists[i].id === id) return this.playlists[i];
    return null;
  };
  AL.prototype.getStream = function(id){
    for(var i = 0; i < this.streams.length; i++) if(this.streams[i].id === id) return this.streams[i];
    return null;
  };
  //"Whatever this id names" — the layer carries one of two ids and every consumer (overlay
  //colour, layer subtitle, export) wants the record without caring which list it came from.
  AL.prototype.resolve = function(playlistId, streamId){
    if(playlistId != null){ var p = this.getPlaylist(playlistId); if(p) return p; }
    if(streamId != null){ var s = this.getStream(streamId); if(s) return s; }
    return null;
  };

  AL.prototype.createPlaylist = function(spec){
    spec = spec || {};
    var p = AL.normalizePlaylist({
      id: spec.id || this._nextId('pl'),
      name: spec.name || 'New Playlist', folder: spec.folder, color: spec.color,
      mode: spec.mode, order: spec.order, crossfadeSec: spec.crossfadeSec, gapSec: spec.gapSec,
      acoustics: spec.acoustics, condition: spec.condition, tracks: spec.tracks
    });
    this.playlists.push(p);
    this._changed();
    return p;
  };

  AL.prototype.createStream = function(spec){
    spec = spec || {};
    var s = AL.normalizeStream({
      id: spec.id || this._nextId('sr'),
      name: spec.name || 'New Stream', folder: spec.folder, color: spec.color,
      url: spec.url, relay: spec.relay, volume: spec.volume, assetId: spec.assetId,
      acoustics: spec.acoustics, condition: spec.condition
    });
    this.streams.push(s);
    this._changed();
    return s;
  };

  //Shallow-merge a patch and re-normalize, so a bad value from the UI can never persist.
  //Same contract as layer-store.setBedParams — and, like it, deliberately OUTSIDE the op
  //log: a playlist is configuration, not a stroke, and undo belongs to painting.
  AL.prototype.updatePlaylist = function(id, patch){
    var p = this.getPlaylist(id);
    if(!p) return null;
    var merged = {}; for(var k in p) if(p.hasOwnProperty(k)) merged[k] = p[k];
    for(var j in patch) if(patch.hasOwnProperty(j)) merged[j] = patch[j];
    merged.id = p.id;
    var next = AL.normalizePlaylist(merged);
    this.playlists[this.playlists.indexOf(p)] = next;
    this._changed();
    return next;
  };

  AL.prototype.updateStream = function(id, patch){
    var s = this.getStream(id);
    if(!s) return null;
    var merged = {}; for(var k in s) if(s.hasOwnProperty(k)) merged[k] = s[k];
    for(var j in patch) if(patch.hasOwnProperty(j)) merged[j] = patch[j];
    merged.id = s.id;
    var next = AL.normalizeStream(merged);
    this.streams[this.streams.indexOf(s)] = next;
    this._changed();
    return next;
  };

  AL.prototype.duplicatePlaylist = function(id){
    var p = this.getPlaylist(id);
    if(!p) return null;
    return this.createPlaylist({ name: p.name + ' copy', folder: p.folder, color: p.color,
      mode: p.mode, order: p.order, crossfadeSec: p.crossfadeSec, gapSec: p.gapSec.slice(),
      acoustics: p.acoustics, condition: p.condition, tracks: p.tracks });
  };

  AL.prototype.removePlaylist = function(id){
    var i = this.playlists.indexOf(this.getPlaylist(id));
    if(i < 0) return false;
    this.playlists.splice(i, 1);
    this._changed();
    return true;
  };
  AL.prototype.removeStream = function(id){
    var i = this.streams.indexOf(this.getStream(id));
    if(i < 0) return false;
    this.streams.splice(i, 1);
    this._changed();
    return true;
  };

  AL.prototype.createFolder = function(name){
    var f = { id: this._nextId('afld'), name: name != null ? String(name) : 'New Folder' };
    this.folders.push(f);
    this._changed();
    return f;
  };
  AL.prototype.renameFolder = function(id, name){
    for(var i = 0; i < this.folders.length; i++){
      if(this.folders[i].id === id){ this.folders[i].name = String(name); this._changed(); return true; }
    }
    return false;
  };
  //Deleting a folder never deletes what is in it — the entries fall back to unfiled, the way
  //B.soundFolders.deleteFolder does. Losing a playlist because you tidied a folder would be
  //an unpleasant surprise, and there is no undo on this side.
  AL.prototype.deleteFolder = function(id){
    var n = this.folders.length;
    this.folders = this.folders.filter(function(f){ return f.id !== id; });
    if(this.folders.length === n) return false;
    this.playlists.forEach(function(p){ if(p.folder === id) p.folder = null; });
    this.streams.forEach(function(s){ if(s.folder === id) s.folder = null; });
    this._changed();
    return true;
  };

  AL.prototype.serialize = function(){
    return { version: '1', seq: this._seq,
             playlists: this.playlists, streams: this.streams, folders: this.folders };
  };

  //Replace the whole library from a persisted doc. `_seq` is restored AND floored past every
  //id actually present, so a doc written by an older build (or hand-edited) can never mint an
  //id that collides with one a layer already points at.
  AL.prototype.load = function(doc){
    doc = doc || {};
    var self = this;
    this.playlists = (doc.playlists || []).filter(function(p){ return p && p.id != null; }).map(AL.normalizePlaylist);
    this.streams   = (doc.streams   || []).filter(function(s){ return s && s.id != null; }).map(AL.normalizeStream);
    this.folders   = (doc.folders   || []).filter(function(f){ return f && f.id != null; })
                        .map(function(f){ return { id: String(f.id), name: f.name != null ? String(f.name) : 'Folder' }; });
    this._seq = (doc.seq | 0) || 0;
    var bump = function(id){
      var m = /-(\d+)$/.exec(String(id));
      if(m && +m[1] > self._seq) self._seq = +m[1];
    };
    this.playlists.forEach(function(p){ bump(p.id); });
    this.streams.forEach(function(s){ bump(s.id); });
    this.folders.forEach(function(f){ bump(f.id); });
    this._changed();
    return this;
  };

  ALand.runtime.AmbienceLibrary = AL;

})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = ALand.runtime.AmbienceLibrary;
}
