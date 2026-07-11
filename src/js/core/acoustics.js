//core/acoustics — surface acoustic properties for the sound authoring/export side.
//
//A-land materials are painted for LOOKS (albedo/normal/orm); the SAME painted surface
//also carries ACOUSTIC properties the sound bake consumes. This is the a-land-side
//MIRROR of echo-engine's medium/material-absorption table — the source of truth lives at:
//   /home/david/Documents/webland/echo-engine/src/js/core/medium/material-absorption.js
//We keep a copy here so the editor can (a) default a material's acoustics from a coarse
//surface TYPE the author picks, and (b) serialise per-material properties into
//soundscape.json at export — with NO runtime dependency on echo-engine (the two repos
//ship independently). If echo-engine's TABLE changes, mirror it here too (a lockstep
//test in tests/test-sound compares them byte-for-byte).
//
//The ABRDF-lite surface model, three properties per material:
//  absorption   {low,mid,high} in [0,1] — energy the surface EATS per reflection.
//               0 = perfectly reflective (bright, hard — stone/water), 1 = dead (moss).
//  scattering   scalar in [0,1] — how DIFFUSELY the rest reflects. 0 = mirror-specular
//               (flat cliff wall → distinct slapback echo), 1 = fully diffuse (broken
//               scree/foliage → the echo smears into a dense reverb tail). One scalar,
//               not per-band: at our 3-band coarseness macro-roughness is band-agnostic.
//               Derivable from the material's displacement map (deriveScattering).
//  transmission {low,mid,high} in [0,1] — energy passing THROUGH ~1 m of the material
//               (the bake raises it to the thickness). This is where acoustic IMPEDANCE
//               lives: a hard dense surface (huge impedance mismatch with air) reflects
//               nearly everything → ~0; foliage/thin wood pass sound, bass first. It is
//               deliberately NOT an authored "impedance" knob — absorption already
//               encodes reflectivity, so a separate impedance would double-encode it.
//
//The table is ADDITIVE — append surface types, never renumber.

ALand.core = ALand.core || {};

ALand.core.acoustics = {

  //MIRROR of echo-engine Echo.core.medium.MATERIALS — keep values byte-identical.
  TABLE: {
    rock:    {low: 0.02, mid: 0.03, high: 0.04, scattering: 0.60, transmission: {low: 0.00, mid: 0.00, high: 0.00}}, //rough outcrop: hard but diffusing
    stone:   {low: 0.02, mid: 0.03, high: 0.05, scattering: 0.15, transmission: {low: 0.00, mid: 0.00, high: 0.00}}, //dressed/flat: the slapback surface
    sand:    {low: 0.15, mid: 0.40, high: 0.60, scattering: 0.35, transmission: {low: 0.00, mid: 0.00, high: 0.00}},
    soil:    {low: 0.15, mid: 0.45, high: 0.65, scattering: 0.40, transmission: {low: 0.00, mid: 0.00, high: 0.00}},
    grass:   {low: 0.20, mid: 0.55, high: 0.75, scattering: 0.50, transmission: {low: 0.00, mid: 0.00, high: 0.00}},
    moss:    {low: 0.35, mid: 0.70, high: 0.90, scattering: 0.55, transmission: {low: 0.00, mid: 0.00, high: 0.00}}, //soft, dark, dead
    snow:    {low: 0.45, mid: 0.75, high: 0.90, scattering: 0.45, transmission: {low: 0.05, mid: 0.02, high: 0.00}},
    wood:    {low: 0.10, mid: 0.10, high: 0.12, scattering: 0.25, transmission: {low: 0.30, mid: 0.20, high: 0.10}}, //the thin-wall bass leak
    foliage: {low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: {low: 0.85, mid: 0.60, high: 0.35}}, //hedges barely block, bass least
    water:   {low: 0.01, mid: 0.02, high: 0.02, scattering: 0.10, transmission: {low: 0.02, mid: 0.01, high: 0.01}}, //flat + huge impedance mismatch
    'default': {low: 0.10, mid: 0.20, high: 0.30, scattering: 0.40, transmission: {low: 0.10, mid: 0.05, high: 0.02}}
  },

  //Ordered list for editor dropdowns; 'default' last (the fallback / "unset" choice).
  SURFACE_TYPES: ['rock', 'stone', 'sand', 'soil', 'grass', 'moss', 'snow', 'wood', 'foliage', 'water', 'default'],

  //Coarse absorption for a surface-type name; unknown → default.
  absorptionFor: function(surfaceType){
    return this.TABLE[surfaceType] || this.TABLE['default'];
  },

  //Resolve a material definition (map.json materials[i]) to its {low,mid,high} absorption.
  //Priority: explicit per-material `acoustic` override → `surfaceType` from the table →
  //`default`. Overrides may be partial; missing bands fall back to the type/default value.
  //Accepts BOTH override shapes: the original flat {low,mid,high} and the v2 nested
  //{absorption:{low,mid,high}, …} — old projects keep resolving unchanged.
  resolve: function(material){
    material = material || {};
    var base = this.TABLE[material.surfaceType] || this.TABLE['default'];
    var o = _alAcousticAbsOverride(material.acoustic);
    if(o){
      return {
        low:  _alAcousticsClamp01(o.low  != null ? o.low  : base.low),
        mid:  _alAcousticsClamp01(o.mid  != null ? o.mid  : base.mid),
        high: _alAcousticsClamp01(o.high != null ? o.high : base.high)
      };
    }
    return {low: base.low, mid: base.mid, high: base.high};
  },

  //Full ABRDF resolve: absorption + scattering + transmission, same override-over-type-
  //over-default fallback per property. The bake and the soundscape export consume this;
  //`resolve` above stays the absorption-only view for the frozen materialAbsorption block.
  resolveAcoustics: function(material){
    material = material || {};
    var base = this.TABLE[material.surfaceType] || this.TABLE['default'];
    var abs = this.resolve(material);
    var a = material.acoustic || {};
    var s = (a.scattering != null) ? a.scattering : base.scattering;
    var t = a.transmission || base.transmission;
    var bt = base.transmission;
    return {
      absorption: abs,
      scattering: _alAcousticsClamp01(s),
      transmission: {
        low:  _alAcousticsClamp01(t.low  != null ? t.low  : bt.low),
        mid:  _alAcousticsClamp01(t.mid  != null ? t.mid  : bt.mid),
        high: _alAcousticsClamp01(t.high != null ? t.high : bt.high)
      }
    };
  },

  //Derive a scattering coefficient from a material's displacement map: the acoustic
  //"roughness" is the macro relief the voxel grid can't see (sub-metre bumps on a
  //surface the bake treats as one flat voxel face). heightGrid = n×n luminance in [0,1]
  //(row-major), dispScaleM = the material's displacementScale in metres (full white↔black
  //relief), tileM = the tile's world period in metres. RMS slope of the real-world
  //surface → a saturating map into [0.05, 0.9]. Pure math (Node-testable); the canvas
  //sampling that produces heightGrid lives editor-side.
  deriveScattering: function(heightGrid, n, dispScaleM, tileM){
    if(!heightGrid || !n || n < 2 || !(dispScaleM > 0) || !(tileM > 0)) return null;
    var cellM = tileM / n, sum = 0, sumSq = 0, count = 0;
    for(var y = 0; y < n; y++){
      for(var x = 0; x < n; x++){
        //Forward differences with wrap (tiles repeat, so the seam gradient is real).
        var h  = heightGrid[y * n + x];
        var hx = heightGrid[y * n + ((x + 1) % n)];
        var hy = heightGrid[((y + 1) % n) * n + x];
        var gx = (hx - h) * dispScaleM / cellM;
        var gy = (hy - h) * dispScaleM / cellM;
        var g2 = gx * gx + gy * gy;
        sum += Math.sqrt(g2); sumSq += g2; count++;
      }
    }
    if(!count) return null;
    var rms = Math.sqrt(sumSq / count);
    //Saturating map: dead-flat ≈ 0.05 (nothing is a laboratory mirror), RMS slope ≥ ~0.6
    //(≈ 31°) ≈ fully diffusing. k tuned so typical PBR heights land mid-range.
    var s = 0.05 + 0.85 * Math.min(1, rms / 0.6);
    return Math.round(s * 100) / 100;
  }
};

function _alAcousticsClamp01(v){ v = +v; if(!(v >= 0)) return 0; return v > 1 ? 1 : v; }

//Absorption override from either acoustic shape: v2 nested {absorption:{…}} wins, else the
//original flat {low,mid,high} (only when at least one band is actually set).
function _alAcousticAbsOverride(a){
  if(!a || typeof a !== 'object') return null;
  if(a.absorption && typeof a.absorption === 'object') return a.absorption;
  if(a.low != null || a.mid != null || a.high != null) return a;
  return null;
}
