//playlists.test — a playlist is a first-class reusable asset, and old beds migrate onto it.
//
//A bed used to own its track list inline, which meant two layers wanting the same forest bed
//had to rebuild it clip by clip, and the Mix/Sequence toggle lived on the LAYER even though
//"how do these sounds relate to each other" is a property of the sounds. This pins the new
//model, the one-way migration onto it, and — the part that actually matters — that the
//RESOLUTION seam still produces the exact bed params the frozen manifest expects.
//
//The resolution half is the risky one. Layers now store a reference; the export still wants
//flat params. If that translation drifts, every world's soundscape drifts with it, silently.
//
//Run: node tests/test-sound/playlists.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
[
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerMask.js',
  'src/js/runtime/layers/Layer.js',
  'src/js/runtime/layers/LayerStack.js',
  'src/js/runtime/objects/AmbienceLibrary.js'
].forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));
const L = ALand.runtime.layers;
const AL = ALand.runtime.AmbienceLibrary;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (got ' + JSON.stringify(a) + ')'); }

//--- 1: playlist shape + normalization ----------------------------------------------------
{
  const lib = new AL();
  const p = lib.createPlaylist({ name: 'Forest Bed' });
  ok(p.id && p.id.indexOf('pl-') === 0, 'playlist gets a pl- id');
  eq(p.mode, 'together', 'default mode is together — an ambient bed, not a jukebox');
  eq(p.order, 'ordered', 'default order');
  eq(p.color, AL.DEFAULT_COLOR, 'default colour');
  eq(p.acoustics, false, 'beds are DRY by default');
  eq(p.tracks, [], 'no tracks yet');
  ok(AL.conditionIsEmpty(p.condition), 'a fresh playlist plays always');

  //Junk tolerance: the panel writes straight through, so a bad value must never persist.
  const junk = AL.normalizePlaylist({ id: 'x', mode: 'sideways', order: 7, color: 'blue',
                                      crossfadeSec: -4, gapSec: [30, 5], tracks: [{}, { assetId: 's1', synth: 'wat' }] });
  eq(junk.mode, 'together', 'unknown mode falls back');
  eq(junk.order, 'ordered', 'unknown order falls back');
  eq(junk.color, AL.DEFAULT_COLOR, 'non-hex colour falls back');
  eq(junk.crossfadeSec, 4, 'negative crossfade falls back');
  eq(junk.gapSec, [30, 30], 'an inverted gap range is clamped, not swapped silently');
  eq(junk.tracks.length, 1, 'a track with no assetId is dropped');
  eq(junk.tracks[0].synth, 'none', 'unknown synth falls back');
  eq(junk.tracks[0].semitones, 0, 'pitch is authored in SEMITONES and defaults to none');
  eq(AL.normalizeTrack({ assetId: 'a', semitones: 99 }).semitones, 12, 'semitones clamp to one octave');

  //Idempotence — normalize(normalize(x)) === normalize(x), or a load/save cycle mutates data.
  eq(AL.normalizePlaylist(junk), junk, 'normalizePlaylist is idempotent');
  const s = AL.normalizeStream({ id: 'sr-1', volume: 9 });
  eq(AL.normalizeStream(s), s, 'normalizeStream is idempotent');
  eq(s.volume, 2, 'stream volume clamps to the same 0..2 range tracks use');
}

//--- 2: update merges and re-normalizes ---------------------------------------------------
{
  const lib = new AL();
  const p = lib.createPlaylist({ name: 'Village Music', mode: 'through', color: '#C9A13A' });
  eq(p.color, '#c9a13a', 'hex is lowercased so equality checks in the palette work');

  const after = lib.updatePlaylist(p.id, { crossfadeSec: 6 });
  eq(after.name, 'Village Music', 'update is a MERGE — an untouched field survives');
  eq(after.mode, 'through', 'and so does mode');
  eq(after.crossfadeSec, 6, 'the patched field applied');
  eq(lib.getPlaylist(p.id).crossfadeSec, 6, 'the list holds the updated record');
  eq(lib.updatePlaylist('nope', { name: 'x' }), null, 'updating a missing id is a no-op, not a throw');
}

//--- 3: folders never take their contents with them ---------------------------------------
{
  const lib = new AL();
  const f = lib.createFolder('Outdoor');
  const p = lib.createPlaylist({ name: 'Cave Drips', folder: f.id });
  const s = lib.createStream({ name: 'Radio', folder: f.id, url: 'https://x.example/live' });
  lib.deleteFolder(f.id);
  eq(lib.getFolders().length, 0, 'folder gone');
  eq(lib.getPlaylist(p.id).folder, null, 'its playlist survives, unfiled');
  eq(lib.getStream(s.id).folder, null, 'its stream survives, unfiled');
}

//--- 4: serialize / load round trip, and ids never collide ---------------------------------
{
  const lib = new AL();
  lib.createFolder('Outdoor');
  const p = lib.createPlaylist({ name: 'Forest Bed', mode: 'through', color: '#4f7a52',
    tracks: [{ assetId: 'a', volume: 0.8, semitones: -2, synth: 'grain' },
             { assetId: 'b', advanceAfterSec: 90 }] });
  lib.createStream({ name: 'Radio', url: 'https://x.example/live', relay: 'relay.example' });

  const doc = JSON.parse(JSON.stringify(lib.serialize()));
  const lib2 = new AL();
  lib2.load(doc);
  eq(lib2.serialize().playlists, lib.serialize().playlists, 'playlists round-trip byte-identically');
  eq(lib2.serialize().streams, lib.serialize().streams, 'streams round-trip byte-identically');
  eq(lib2.getPlaylist(p.id).tracks[0].synth, 'grain', 'per-track synth survives the trip');
  eq(lib2.getPlaylist(p.id).tracks[1].advanceAfterSec, 90, 'advanceAfterSec survives the trip');

  //The id-collision guard: a doc whose `seq` lies must not be able to mint an existing id.
  const lying = JSON.parse(JSON.stringify(doc));
  lying.seq = 0;
  const lib3 = new AL();
  lib3.load(lying);
  const fresh = lib3.createPlaylist({ name: 'New' });
  ok(!lib3.getPlaylists().some((x, i) => lib3.getPlaylists().findIndex(y => y.id === x.id) !== i),
     'a doc with a stale seq still cannot mint a duplicate id');
  ok(fresh.id !== p.id, 'specifically, not the id a layer already points at');

  //Garbage entries are dropped rather than loaded as half-records.
  const lib4 = new AL();
  lib4.load({ playlists: [null, { name: 'no id' }, { id: 'pl-9', name: 'ok' }] });
  eq(lib4.getPlaylists().length, 1, 'entries with no id are dropped on load');
}

//--- 5: the layer carries a REFERENCE, and only one --------------------------------------
{
  const p = L.normalizeBedParams({ maskId: 3, playlistId: 'pl-1' });
  eq(p.playlistId, 'pl-1', 'playlistId survives normalization');
  eq(p.streamId, null, 'streamId is null when unset');

  //Both set is the case that would make the overlay and the export disagree about what a
  //region is: each would resolve whichever list it happened to consult first.
  const both = L.normalizeBedParams({ maskId: 3, playlistId: 'pl-1', streamId: 'sr-1' });
  eq(both.playlistId, 'pl-1', 'playlist wins when both are somehow set');
  eq(both.streamId, null, 'and the stream is cleared, not left to be found later');

  const stream = L.normalizeBedParams({ maskId: 3, streamId: 'sr-1' });
  eq(stream.streamId, 'sr-1', 'a stream-only bed keeps its stream');
  eq(L.normalizeBedParams(stream), stream, 'still idempotent with the new fields');
}

//--- 6: colour comes from the playlist, and falls back to the hue wheel --------------------
{
  //The whole reason colour moved off the layer: a hue can only express a fully-saturated
  //swatch, and half the curated palette is deliberately desaturated. Cave must stay grey.
  eq(L.bedColor({ maskId: 1 }, { color: '#6b6f7a' }), '#6b6f7a', 'an assigned playlist supplies the colour verbatim');
  eq(L.bedColor({ maskId: 1 }, { color: 'not-a-hex' }), L.hslHex(L.bedHue({ maskId: 1 }), 0.68, 0.55),
     'a malformed colour falls back rather than reaching the canvas');
  eq(L.bedColor({ maskId: 1 }, null), L.hslHex(67, 0.68, 0.55), 'an unassigned bed keeps the legacy hue wheel');
  eq(L.bedColor({ maskId: 1, hue: 0 }, null), L.hslHex(0, 0.68, 0.55), 'hue 0 is a real hue, not "unset"');

  //hslHex against known values — this conversion is also what the migration uses to carry a
  //legacy bed's colour forward, so an error here silently repaints every migrated world.
  eq(L.hslHex(0, 1, 0.5), '#ff0000', 'hsl(0,100%,50%) is red');
  eq(L.hslHex(120, 1, 0.5), '#00ff00', 'hsl(120,100%,50%) is green');
  eq(L.hslHex(240, 1, 0.5), '#0000ff', 'hsl(240,100%,50%) is blue');
  eq(L.hslHex(0, 0, 0.5), '#808080', 'zero saturation is grey');
  eq(L.hslHex(360, 1, 0.5), '#ff0000', 'hue wraps at 360');
}

//--- 7: the RESOLUTION seam — reference in, frozen bed params out -------------------------
//
//This mirrors layer-bridge's _resolveBedParams. It lives in browser glue (it reaches for
//B.ambience), so as with the bed migration the rule is re-implemented here and pinned. If
//the two ever disagree, the manifest is what breaks.
{
  function condOrNull(c){ return (!c || AL.conditionIsEmpty(c)) ? null : c; }
  function exportTrack(t){
    const out = { assetId: t.assetId };
    if(t.volume != null && t.volume !== 1) out.volume = t.volume;
    if(t.semitones) out.pitch = AL.rateFromSemitones(t.semitones);
    if(t.advanceAfterSec != null) out.advanceAfterSec = t.advanceAfterSec;
    if(t.synth && t.synth !== 'none') out.synth = t.synth;
    return out;
  }
  function resolve(params, entry){
    const base = { maskId: params.maskId, hue: params.hue, bedRadius: params.bedRadius,
                   featherM: params.featherM, pool: params.pool };
    if(!entry) return null;
    if(entry.url !== undefined){
      if(!entry.assetId) return null;
      base.playback = 'mix';
      base.tracks = [{ assetId: entry.assetId, volume: entry.volume }];
      base.acoustics = !!entry.acoustics;
      base.condition = condOrNull(entry.condition);
      base.order = 'ordered'; base.crossfadeSec = 0; base.gapSec = [0, 0];
      return L.normalizeBedParams(base);
    }
    base.playback = entry.mode === 'through' ? 'sequence' : 'mix';
    base.order = entry.order; base.crossfadeSec = entry.crossfadeSec; base.gapSec = entry.gapSec;
    base.acoustics = !!entry.acoustics;
    base.condition = condOrNull(entry.condition);
    base.tracks = entry.tracks.map(exportTrack);
    return L.normalizeBedParams(base);
  }

  const lib = new AL();
  const together = lib.createPlaylist({ name: 'Forest', mode: 'together', acoustics: true,
    tracks: [{ assetId: 'wind', volume: 0.8 }, { assetId: 'birds', semitones: 12 }] });
  const r1 = resolve({ maskId: 4, bedRadius: 3 }, together);
  eq(r1.playback, 'mix', 'together resolves to the mix path — N area emitters on one mask');
  eq(r1.acoustics, true, 'acoustics travels with the playlist now');
  eq(r1.tracks.length, 2, 'both tracks came across');
  eq(r1.tracks[0].volume, 0.8, 'per-track volume survives');
  eq(r1.tracks[1].pitch, 2, '+12 semitones exports as playbackRate 2 — an octave, not the number 12');
  ok(r1.tracks[0].pitch === undefined, 'an unpitched track writes no pitch key, so old beds keep their bytes');
  eq(r1.condition, null, 'a playlist that plays always writes no condition block');

  const through = lib.createPlaylist({ name: 'Village', mode: 'through', order: 'shuffle',
    crossfadeSec: 5, gapSec: [8, 20], tracks: [{ assetId: 'fiddle' }] });
  const r2 = resolve({ maskId: 5 }, through);
  eq(r2.playback, 'sequence', 'through resolves to the sequence path — one playlists[] entry');
  eq(r2.order, 'shuffle', 'order came across');
  eq(r2.crossfadeSec, 5, 'crossfade came across');
  eq(r2.gapSec, [8, 20], 'the full gap RANGE came across, not just its max');

  //A stream is a one-track mix bed. It needs no sequence machinery at all — there is nothing
  //to order, crossfade or advance past — so it exports through the path echo already plays.
  const st = lib.createStream({ name: 'Radio', url: 'https://x.example/live', volume: 0.7 });
  st.assetId = 'snd-42';
  const r3 = resolve({ maskId: 6 }, st);
  eq(r3.playback, 'mix', 'a stream resolves to mix');
  eq(r3.tracks, [{ assetId: 'snd-42', volume: 0.7 }], 'exactly one track, pointing at the owned clip');

  //An empty-URL stream has no clip yet. Skipping it is right: exporting a bed whose asset
  //does not exist would produce an emitter that resolves to nothing and plays silence.
  const empty = lib.createStream({ name: 'Unfinished' });
  eq(resolve({ maskId: 7 }, empty), null, 'a stream with no clip yet is skipped');
  eq(resolve({ maskId: 8 }, null), null, 'a bed with nothing assigned is skipped');

  //Situations survive, in the vocabulary SoundscapeExport._alNormalizeCondition speaks.
  const night = lib.createPlaylist({ name: 'Night', tracks: [{ assetId: 'owl' }],
    condition: { timeOfDay: ['Night'], windEnabled: true, windMin: 5, windMax: 30 } });
  const r4 = resolve({ maskId: 9 }, night);
  eq(r4.condition.timeOfDay, ['Night'], 'time-of-day gate came across');
  eq(r4.condition.windEnabled, true, 'wind gate came across');
  eq(r4.condition.windMax, 30, 'wind range came across');
}

//--- 8: the bed → playlist migration ------------------------------------------------------
//
//Re-implemented from layer-store._migrateBedPlaylists (browser glue), same as the bed
//migration is re-implemented in bed-layers.test. What is pinned: nothing is lost, the
//vocabulary flips correctly, and running it twice changes nothing.
{
  function migrate(stack, lib){
    let made = 0;
    stack.layers.forEach(l => {
      if(l.kind !== 'bed' || !l.bed) return;
      const p = l.bed.params;
      if(!p || p.playlistId || p.streamId) return;
      const tracks = p.tracks || [];
      if(!tracks.length) return;
      const pl = lib.createPlaylist({
        name: l.name, color: L.hslHex(L.bedHue(p), 0.68, 0.55),
        mode: p.playback === 'sequence' ? 'through' : 'together',
        order: p.order, crossfadeSec: p.crossfadeSec, gapSec: p.gapSec,
        acoustics: p.acoustics, condition: p.condition,
        tracks: tracks.map(t => ({ assetId: t.assetId, volume: t.volume,
                                   semitones: t.pitch != null ? AL.semitonesFromRate(t.pitch) : 0,
                                   advanceAfterSec: t.advanceAfterSec, synth: 'none' }))
      });
      l.bed.params = L.normalizeBedParams(Object.assign({}, p, { playlistId: pl.id, tracks: [], condition: null }));
      made++;
    });
    return made;
  }

  const stack = L.defaultStack();
  const bed = stack.layers.find(l => l.kind === 'bed');
  ok(!!bed, 'a fresh stack seeds one bed layer');
  bed.name = 'Deep Woods';
  bed.bed.params = L.normalizeBedParams({
    maskId: 2, hue: 134, acoustics: true, playback: 'sequence', order: 'shuffle',
    crossfadeSec: 5, gapSec: [3, 9],
    tracks: [{ assetId: 'wind', volume: 0.8 }, { assetId: 'birds', pitch: 2 },
             { assetId: 'radio', advanceAfterSec: 120 }],
    condition: { timeOfDay: ['Dusk'] }
  });

  const lib = new AL();
  eq(migrate(stack, lib), 1, 'one bed migrated');
  const pl = lib.getPlaylists()[0];
  eq(pl.name, 'Deep Woods', 'the playlist is named after the layer that owned it');
  eq(pl.mode, 'through', 'sequence became through');
  eq(pl.order, 'shuffle', 'order came across');
  eq(pl.crossfadeSec, 5, 'crossfade came across');
  eq(pl.gapSec, [3, 9], 'gap range came across');
  eq(pl.acoustics, true, 'acoustics came across');
  eq(pl.condition.timeOfDay, ['Dusk'], 'the situation gate came across');
  eq(pl.tracks.length, 3, 'no track was lost');
  eq(pl.tracks.map(t => t.assetId), ['wind', 'birds', 'radio'], 'track ORDER is preserved');
  eq(pl.tracks[0].volume, 0.8, 'per-track volume preserved');
  eq(pl.tracks[1].semitones, 12, 'a legacy playbackRate of 2 comes back as +12 semitones');
  eq(pl.tracks[2].advanceAfterSec, 120, 'advanceAfterSec preserved — a stream still needs it');
  eq(pl.color, L.hslHex(134, 0.68, 0.55), 'the legacy hue became the playlist colour, so the map looks unchanged');

  eq(bed.bed.params.playlistId, pl.id, 'the layer now references the playlist');
  eq(bed.bed.params.tracks, [], 'and its inline list is cleared, so the two cannot disagree');
  eq(bed.bed.params.hue, 134, 'the legacy hue is LEFT on the layer as the fallback');
  eq(bed.bed.params.maskId, 2, 'maskId untouched — the painted region is unaffected');

  //Idempotence: the migration runs on every load.
  eq(migrate(stack, lib), 0, 'a second run migrates nothing');
  eq(lib.getPlaylists().length, 1, 'and mints no duplicate playlist');

  //A bed with no tracks gets no playlist — an empty playlist nobody asked for is clutter.
  const stack2 = L.defaultStack();
  const lib2 = new AL();
  eq(migrate(stack2, lib2), 0, 'a bed with no tracks is left unassigned');
  eq(lib2.getPlaylists().length, 0, 'and no empty playlist is invented for it');
}

//--- 9: serializeLayer still round-trips the new fields ------------------------------------
{
  const l = L.Layer({ kind: 'bed', name: 'Radio Corner' });
  l.bed.params = L.normalizeBedParams({ maskId: 7, streamId: 'sr-3' });
  const back = L.Layer(JSON.parse(JSON.stringify(L.serializeLayer(l))));
  eq(back.bed.params.streamId, 'sr-3', 'streamId survives the layer round trip');
  eq(back.bed.params.playlistId, null, 'playlistId stays null');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
