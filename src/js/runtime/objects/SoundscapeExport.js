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
//               volume?, loop?, distanceModel?, refDistance?, maxDistance? }]
//              kind ∈ point | listener | line  (this pass; echo also has cone/area)
//  materialAbsorption: { <materialName>: {low,mid,high} }           (surface absorption)
//  biomeMap:           { <materialName>: <biome> }                  (ecotope seam; emitted only
//                                                                    when materials tag a biome)
//Loudness is LINEAR everywhere (no dB). Falloff is NOT authored — refDistance/maxDistance/
//distanceModel come from the CLIP's config (echo derives distance gain at runtime).

ALand.runtime = ALand.runtime || {};

ALand.runtime.SoundscapeExport = {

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
      return e;
    });

    //emitters[]: each placed emitter → an echo entry. Unresolved clips are skipped.
    var emitters = [], src = opts.emitters || [];
    for(var k = 0; k < src.length; k++){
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
    //Head-locked ambience: echo ignores world position (it follows the listener).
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
