//SoundscapeExport — build echo-engine's soundscape.json manifest from a-land authoring data.
//
//This is the "authoring output" seam: it turns the project's placed emitters, imported sound
//clips, and painted-material acoustics into the FROZEN manifest echo-engine's SoundscapeStreamer
//loads (validateManifest requires only version + assets[] + emitters[]; everything else is
//additive/optional). Pure data — no DOM, no THREE — so it round-trips in a Node test against
//echo-engine's own validator. The disk writer (paths, POSTing the file) lives in save.js.
//
//Contract mirrored (see /home/david/Documents/webland/echo-engine):
//  assets:   [{ id, url, gain? }]                                   (gain = per-clip loudness)
//  emitters: [{ id, kind, assetId, position:[x,y,z] | points:[[x,y,z]…],
//               volume?, loop?, dry?, distanceModel?, refDistance?, maxDistance? }]
//              kind ∈ point | listener | line  (this pass; echo also has cone/area)
//              dry = opt out of baked room acoustics (echo's FLAG_DRY)
//              condition? = { timeOfDay?[], weather?[], waterZone?[], windEnabled?, windMin?,
//                             windMax? } — echo gates the ACTIVE SET on it (core/conditions).
//                             Values are lowercase tokens; see _alCondToken.
//  ecotope:  [ <pool> ]  — RANDOMISED/PERIODIC sources. NOTE THE FAN-OUT: an authored
//            emitter carrying trigger.mode === 'interval' becomes a POOL here and does NOT
//            appear in emitters[] at all. One authored thing, two possible destinations —
//            surprising enough to be worth stating up front. Continuous emitters (the
//            default) are unaffected and still go to emitters[].
//  materialAbsorption: { <materialName>: {low,mid,high} }           (surface absorption)
//  biomeMap:           { <materialName>: <biome> }                  (ecotope seam; emitted only
//                                                                    when materials tag a biome)
//Loudness is LINEAR everywhere (no dB). Falloff is NOT authored — refDistance/maxDistance/
//distanceModel come from the CLIP's config (echo derives distance gain at runtime).

ALand.runtime = ALand.runtime || {};

//The editor's ConditionEditor stores DISPLAY strings ("Dawn", "Above water"); echo's
//ecotope pools have always spoken lowercase tokens ("day", "clear"). Both are now matched
//by the same core/conditions rule against ONE context object, so they must share one
//vocabulary — normalised here, at the authoring/runtime boundary, rather than asking the
//game to guess which dialect a given condition came from. Unknown values pass through
//lowercased so a hand-edited project isn't silently dropped.
var _AL_COND_TOKENS = {
  'above water': 'above', 'below water': 'below', 'underwater': 'below'
};
function _alCondToken(v){
  if(typeof v !== 'string') return v;
  var k = v.trim().toLowerCase();
  return _AL_COND_TOKENS[k] || k;
}

//Strip an authored condition block down to what actually constrains something, so an
//untouched ConditionEditor serialises to NOTHING rather than to a block of empty arrays
//and disabled ranges. echo treats a missing category as unconstrained, so "always audible"
//and "no condition key" are the same statement — and the manifest stays readable.
//Pure + exported for the tests. Returns null when nothing is constrained.
function _alNormalizeCondition(c){
  if(!c) return null;
  var out = null, keys = ['timeOfDay', 'weather', 'waterZone'];
  for(var i = 0; i < keys.length; i++){
    var v = c[keys[i]];
    if(Array.isArray(v) && v.length){ (out = out || {})[keys[i]] = v.map(_alCondToken); }
  }
  //Wind is a RANGE gate, not a list: it only means anything when the host reports a wind
  //speed via echo's setContext. Carried through when enabled so a game that supplies it
  //gets the gate; ignored (permissively) by hosts that don't.
  if(c.windEnabled){
    out = out || {};
    out.windEnabled = true;
    if(c.windMin != null) out.windMin = c.windMin;
    if(c.windMax != null) out.windMax = c.windMax;
  }
  return out;
}

//Is this emitter periodic rather than continuous?
function _alIsInterval(inst){
  return !!(inst && inst.trigger && inst.trigger.mode === 'interval');
}

function _alIsBed(inst){ return !!(inst && inst.emitterKind === 'bed'); }

//An ambient BED → N `area` emitters (one per continuous loop layer, all sharing the bed's
//maskId) plus, optionally, one ecotope pool anchored to that same mask.
//
//"Several sounds in one painted region" needs no new manifest object: it IS N area emitters
//on one mask. Resisting a bed-group type here is deliberate — echo already expresses this,
//and a parallel container would be a second thing to keep in sync for no expressive gain.
//
//Beds are DRY by default (near-field, no world position to occlude against); the inspector's
//"React to environment acoustics" toggle is what sets dry:false.
function _alBedEntries(inst, byId, out, pools){
  var layers = inst.layers || [];
  for(var i = 0; i < layers.length; i++){
    var L = layers[i] || {};
    if(L.assetId == null || !byId[L.assetId]) continue;      //unresolved clip: skip
    var cfg = byId[L.assetId].config || {};
    var e = {
      id: inst.id + ':' + i,
      kind: 'area',
      assetId: L.assetId,
      maskId: inst.maskId,
      bedRadius: inst.bedRadius != null ? inst.bedRadius : 3,
      loop: cfg.loop !== false,
      dry: inst.dry !== false
    };
    if(L.volume != null) e.volume = L.volume;
    if(L.pitch != null) e.playbackRate = L.pitch;
    var cond = _alNormalizeCondition(inst.condition);
    if(cond) e.condition = cond;
    out.push(e);
  }
  //The bed's scatter pool: same machinery as a periodic point emitter, anchored to the
  //painted region instead of to a point.
  var p = inst.pool;
  if(p && p.entries && p.entries.length){
    var sp = p.spawn || {};
    var pool = {
      id: 'pool-' + inst.id,
      maskId: inst.maskId,
      entries: p.entries.filter(function(en){ return en && en.assetId != null && byId[en.assetId]; }),
      spawn: {
        anchor: 'mask',
        minInterval: sp.minInterval != null ? sp.minInterval : 4,
        maxInterval: sp.maxInterval != null ? sp.maxInterval : 12,
        probability: sp.probability != null ? sp.probability : 1,
        scatter: sp.scatter || [3, 25]
      }
    };
    if(sp.elevation) pool.spawn.elevation = sp.elevation;
    if(sp.maskThreshold != null) pool.spawn.maskThreshold = sp.maskThreshold;
    var bcond = _alNormalizeCondition(inst.condition);
    if(bcond){
      if(bcond.timeOfDay) pool.timeOfDay = bcond.timeOfDay;
      if(bcond.weather) pool.weather = bcond.weather;
    }
    if(pool.entries.length) pools.push(pool);
  }
}

//An interval-triggered emitter → an echo ecotope POOL anchored at its own position.
//
//Every authored field maps 1:1 onto the pool `spawn` block echo already had, which is the
//point: periodicity, probability, position jitter and volume/pitch variation are machinery
//echo has shipped since the ecotope engine landed — a-land simply never wrote a pool. This
//is authoring for something that already works, not a new runtime feature.
function _alEmitterPool(inst, byId, heightAt){
  if(!inst || inst.assetId == null || !byId[inst.assetId]) return null;
  var t = inst.trigger || {};
  var y = heightAt ? heightAt(inst.x, inst.z) : (inst.y || 0);
  var pool = {
    id: 'pool-' + inst.id,
    position: [inst.x, y + (inst.yOffset || 0), inst.z],
    entries: [{ assetId: inst.assetId, weight: 1 }],
    spawn: {
      anchor: 'point',
      minInterval: t.minInterval != null ? t.minInterval : 4,
      maxInterval: t.maxInterval != null ? t.maxInterval : 12,
      probability: t.probability != null ? t.probability : 1
    }
  };
  //Ranges are omitted entirely when the author didn't vary them — echo's own defaults are
  //"no variation", so an absent key and a [1,1] range mean the same thing and the smaller
  //manifest is the readable one.
  if(t.jitterR) pool.spawn.scatter = [t.jitterR[0], t.jitterR[1]];
  if(t.jitterY) pool.spawn.elevation = [t.jitterY[0], t.jitterY[1]];
  var e = pool.entries[0];
  if(t.volumeVar) e.volume = [t.volumeVar[0], t.volumeVar[1]];
  else if(inst.volume != null) e.volume = [inst.volume, inst.volume];
  if(t.pitchVar) e.pitch = [t.pitchVar[0], t.pitchVar[1]];
  var cond = _alNormalizeCondition(inst.condition);
  if(cond){
    //Pools carry their condition categories at the TOP level (echo's historical shape), not
    //in a nested block — core/conditions reads both, but match the engine's own schema.
    if(cond.timeOfDay) pool.timeOfDay = cond.timeOfDay;
    if(cond.weather) pool.weather = cond.weather;
  }
  return pool;
}

ALand.runtime.SoundscapeExport = {

  normalizeCondition: _alNormalizeCondition,
  isIntervalEmitter: _alIsInterval,

  //echo-engine soundscape manifest version this builder targets.
  VERSION: '0.1.0',

  //Build the manifest object. opts:
  //  bounds        : mapJson.bounds { size:[w,d], verticalRange:[lo,hi] }
  //  emitters      : flat array of placed emitter instances
  //                  ({ id, assetId, emitterKind, x, z, yOffset?, volume?, points? })
  //  soundAssets   : SoundLibrary.getAssets() — [{ id, config:{gain,refDistance,maxDistance,
  //                  distanceModel,loop}, ... }]
  //  materials     : mapJson.materials — [{ name, surfaceType?, acoustic?, biome? }]
  //  heightAt      : optional fn(x,z)→y for point-emitter elevation (else inst.y||0)
  //  assetUrl      : optional fn(asset)→url (else asset.url || asset.id)
  //  baseUrl       : optional manifest baseUrl prefix
  //  probeField    : optional baked-acoustics header { url, version, bounds, dims,
  //                  stride, fields } (additive manifest key; the raw Float32 probes
  //                  live in the sibling file `url` names — see SoundProbeBake)
  build: function(opts){
    opts = opts || {};
    var soundAssets = opts.soundAssets || [];
    var materials   = opts.materials || [];
    var heightAt    = typeof opts.heightAt === 'function' ? opts.heightAt : null;
    var assetUrl    = typeof opts.assetUrl === 'function' ? opts.assetUrl : function(a){ return a.url || a.id; };

    //Index clips by id for per-emitter range/loop defaults.
    var byId = {};
    for(var i = 0; i < soundAssets.length; i++) byId[soundAssets[i].id] = soundAssets[i];

    //assets[]: every imported clip (echo loads referenced ones on demand).
    var assets = soundAssets.map(function(a){
      var e = { id: a.id, url: assetUrl(a) };
      var g = a.config && a.config.gain;
      if(g != null) e.gain = g;
      //A live stream is played through a MediaElement rather than decoded into memory. The
      //flag rides the ASSET, not the emitter — which is exactly why a point source, a line
      //and a bed can all point at a radio with no emitter-schema change at all.
      if(a.config && a.config.stream) e.stream = true;
      return e;
    });

    //Each placed emitter goes to ONE of two places (see the header's fan-out note):
    //continuous ones become emitters[] entries; interval-triggered ones become ecotope[]
    //pools anchored at their own position. Unresolved clips are skipped either way.
    var emitters = [], pools = [], src = opts.emitters || [];
    for(var k = 0; k < src.length; k++){
      //An ambient bed fans out to N area emitters (+ maybe a pool) — see _alBedEntries.
      if(_alIsBed(src[k])){ _alBedEntries(src[k], byId, emitters, pools); continue; }
      if(_alIsInterval(src[k])){
        var pool = _alEmitterPool(src[k], byId, heightAt);
        if(pool) pools.push(pool);
        continue;
      }
      var entry = _alEmitterEntry(src[k], byId, heightAt);
      if(entry) emitters.push(entry);
    }

    //materialAbsorption: resolve EVERY painted material by name (echo blends by the names
    //getMaterialMaskAt returns; our names rarely match echo's built-in table, so emit them all).
    //materialAcoustics (additive, v2): the full ABRDF-lite struct per material —
    //{ absorption, scattering, transmission } — for consumers that speak it; absorption-only
    //readers keep using materialAbsorption unchanged.
    var materialAbsorption = {}, materialAcoustics = {}, hasAbs = false, biomeMap = {}, hasBiome = false;
    var AC = ALand.core && ALand.core.acoustics;
    for(var m = 0; m < materials.length; m++){
      var mat = materials[m];
      if(!mat || typeof mat.name !== 'string') continue;
      materialAbsorption[mat.name] = AC ? AC.resolve(mat) : { low: 0.1, mid: 0.2, high: 0.3 };
      if(AC && AC.resolveAcoustics) materialAcoustics[mat.name] = AC.resolveAcoustics(mat);
      hasAbs = true;
      if(typeof mat.biome === 'string' && mat.biome){ biomeMap[mat.name] = mat.biome; hasBiome = true; }
    }

    var out = {
      version: this.VERSION,
      bounds: _alSoundscapeBounds(opts.bounds),
      assets: assets,
      emitters: emitters
    };
    if(pools.length) out.ecotope = pools;   //periodic/jittered sources (additive)
    //Painted-region atlas header. The planes themselves live in the sibling .bin `url` names
    //(same shape as probeField), and Echo.core.masks.fromPacked reads this back.
    if(opts.masks) out.masks = opts.masks;
    if(opts.baseUrl) out.baseUrl = opts.baseUrl;
    if(hasAbs) out.materialAbsorption = materialAbsorption;
    if(hasAbs && AC && AC.resolveAcoustics) out.materialAcoustics = materialAcoustics;
    if(hasBiome) out.biomeMap = biomeMap;   //ecotope seam: only when materials tag a biome
    if(opts.probeField) out.probeField = opts.probeField;   //baked acoustics (additive)
    return out;
  }
};

//Map one placed emitter instance → an echo emitter entry (or null if its clip is missing).
function _alEmitterEntry(inst, byId, heightAt){
  if(!inst || inst.assetId == null || !byId[inst.assetId]) return null;
  var cfg = byId[inst.assetId].config || {};
  var kind = inst.emitterKind === 'line' ? 'line'
           : inst.emitterKind === 'listener' ? 'listener' : 'point';
  var e = { id: inst.id, kind: kind, assetId: inst.assetId };
  e.loop = cfg.loop !== false;   //clips default to looping ambience
  if(inst.volume != null) e.volume = inst.volume;   //optional per-emitter trim (clip gain rides assets[])
  //Placed sources are wet by default; only emit the key when the author opted out.
  if(kind !== 'listener' && inst.dry) e.dry = true;
  //Authored availability (time of day / weather / above-below water / wind). echo gates the
  //ACTIVE SET on this — an emitter whose condition doesn't match never spawns.
  var cond = _alNormalizeCondition(inst.condition);
  if(cond) e.condition = cond;

  if(kind === 'line'){
    //curve:'curve' densifies the stored CONTROL points through the shared Catmull-Rom
    //(core/curve) — echo's LineEmitter contract is untouched, it just receives more points.
    //yOffset lifts every point (matching the gizmo render); node y stays the terrain height.
    var pts;
    if(inst.curve === 'curve' && ALand.core && ALand.core.curve){
      pts = ALand.core.curve.emitterShape(inst);
    } else {
      pts = []; var srcPts = (inst.points && inst.points.length) ? inst.points : [[inst.x, 0, inst.z]];
      for(var pi = 0; pi < srcPts.length; pi++) pts.push(srcPts[pi].slice());
    }
    if(inst.yOffset){ for(var yi = 0; yi < pts.length; yi++) pts[yi][1] += inst.yOffset; }
    e.points = pts;
  } else if(kind === 'listener'){
    //Head-locked ambience: echo ignores world position (it follows the listener). It is also
    //DRY — no world position means no meaningful occlusion, and letting a cave raise the
    //wetness of the player's own wind layer drowns it. Stated explicitly rather than left to
    //echo's constructor default so the manifest records the intent; an author who wants a
    //head-locked source in the room sets inst.dry = false.
    e.dry = inst.dry !== false;
  } else {
    var y = heightAt ? heightAt(inst.x, inst.z) : (inst.y || 0);
    e.position = [inst.x, y + (inst.yOffset || 0), inst.z];
  }
  //Distance model + range come from the clip (echo derives falloff; not authored per emitter).
  //Listener sources have no distance attenuation, so skip them there.
  if(kind !== 'listener'){
    e.distanceModel = cfg.distanceModel || 'inverse';
    e.refDistance = cfg.refDistance != null ? cfg.refDistance : 1;
    e.maxDistance = cfg.maxDistance != null ? cfg.maxDistance : 10000;
  }
  return e;
}

//Normalise bounds to echo's { size:[w,h], verticalRange:[lo,hi] }.
function _alSoundscapeBounds(bounds){
  bounds = bounds || {};
  var size = bounds.size && bounds.size.length === 2 ? [bounds.size[0], bounds.size[1]] : [1024, 1024];
  //echo's `verticalRange` is its decode key for stored heights, so it carries our
  //ENCODING envelope — not the authoring clamp. The field name is frozen by echo's
  //contract; only the value's source changed.
  var enc = ALand.core.heightEncoding({ bounds: bounds });
  var vr = (enc[1] > enc[0]) ? [enc[0], enc[1]] : [0, 256];
  return { size: size, verticalRange: vr };
}
