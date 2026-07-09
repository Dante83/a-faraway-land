//core/acoustics — surface acoustic properties for the sound authoring/export side.
//
//A-land materials are painted for LOOKS (albedo/normal/orm); the SAME painted surface
//also carries an ACOUSTIC absorption coefficient the sound bake consumes. This is the
//a-land-side MIRROR of echo-engine's medium/material-absorption table — the frozen
//source of truth lives at:
//   /home/david/Documents/webland/echo-engine/src/js/core/medium/material-absorption.js
//We keep a copy here so the editor can (a) default a material's absorption from a coarse
//surface TYPE the author picks, and (b) serialise per-material {low,mid,high} into
//soundscape.json's `materialAbsorption` block at export — with NO runtime dependency on
//echo-engine (the two repos ship independently).
//
//Absorption is a coarse three-band coefficient (low/mid/high) in [0,1]: 0 = perfectly
//reflective (bright, hard — stone/water), 1 = fully absorbed (dead, soft — moss/snow).
//The table is ADDITIVE — append surface types, never renumber — to stay in lockstep with
//echo-engine's additive contract. If echo-engine's TABLE changes, mirror it here too.

ALand.core = ALand.core || {};

ALand.core.acoustics = {

  //MIRROR of echo-engine Echo.core.medium.MATERIALS — keep values byte-identical.
  TABLE: {
    rock:    {low: 0.02, mid: 0.03, high: 0.04}, //hard, bright, reflective
    stone:   {low: 0.02, mid: 0.03, high: 0.05},
    sand:    {low: 0.15, mid: 0.40, high: 0.60},
    soil:    {low: 0.15, mid: 0.45, high: 0.65},
    grass:   {low: 0.20, mid: 0.55, high: 0.75},
    moss:    {low: 0.35, mid: 0.70, high: 0.90}, //soft, dark, dead
    snow:    {low: 0.45, mid: 0.75, high: 0.90},
    wood:    {low: 0.10, mid: 0.10, high: 0.12},
    foliage: {low: 0.10, mid: 0.40, high: 0.70},
    water:   {low: 0.01, mid: 0.02, high: 0.02}, //very reflective surface
    'default': {low: 0.10, mid: 0.20, high: 0.30}
  },

  //Ordered list for editor dropdowns; 'default' last (the fallback / "unset" choice).
  SURFACE_TYPES: ['rock', 'stone', 'sand', 'soil', 'grass', 'moss', 'snow', 'wood', 'foliage', 'water', 'default'],

  //Coarse absorption for a surface-type name; unknown → default.
  absorptionFor: function(surfaceType){
    return this.TABLE[surfaceType] || this.TABLE['default'];
  },

  //Resolve a material definition (map.json materials[i]) to its {low,mid,high} absorption.
  //Priority: explicit per-material `acoustic` override → `surfaceType` from the table →
  //`default`. An override may be partial; missing bands fall back to the type/default value.
  resolve: function(material){
    material = material || {};
    var base = this.TABLE[material.surfaceType] || this.TABLE['default'];
    var o = material.acoustic;
    if(o && typeof o === 'object'){
      return {
        low:  _alAcousticsClamp01(o.low  != null ? o.low  : base.low),
        mid:  _alAcousticsClamp01(o.mid  != null ? o.mid  : base.mid),
        high: _alAcousticsClamp01(o.high != null ? o.high : base.high)
      };
    }
    return {low: base.low, mid: base.mid, high: base.high};
  }
};

function _alAcousticsClamp01(v){ v = +v; if(!(v >= 0)) return 0; return v > 1 ? 1 : v; }
