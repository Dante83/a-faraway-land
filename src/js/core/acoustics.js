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
//               scree/foliage → the echo smears into a dense reverb tail). Stored as one
//               scalar because the bake applies ONE specular/diffuse branch per ray —
//               but it is no longer DERIVED as one. Macro-roughness is emphatically not
//               band-agnostic (a 3 cm bump is invisible to a 1.37 m wave), so
//               deriveScattering estimates it per octave and averages at the end. See
//               that function; the earlier claim in this comment was simply wrong.
//  transmission {low,mid,high} in [0,1] — energy passing THROUGH ~1 m of the material
//               (the bake raises it to the thickness). This is where acoustic IMPEDANCE
//               lives: a hard dense surface (huge impedance mismatch with air) reflects
//               nearly everything → ~0; foliage/thin wood pass sound, bass first. It is
//               deliberately NOT an authored "impedance" knob — absorption already
//               encodes reflectivity, so a separate impedance would double-encode it.
//
//The table is ADDITIVE — append surface types, never renumber.

ALand.core = ALand.core || {};

//Octave centres deriveScattering evaluates its Rayleigh gate on. 250 Hz – 4 kHz is ISO
//11654's rating range, which is also the band set echo-engine's ground absorption was
//derived on — one band axis serves both halves of the surface model.
var _AL_SCATTER_BANDS_HZ = [250, 500, 1000, 2000, 4000];
var _AL_SPEED_OF_SOUND = 343;    //m/s, 20 °C dry air — matches SoundProbeBake's constant
//Nothing is a laboratory mirror: edge and small-scale diffraction leave a little energy
//out of the specular lobe even off dead-flat ground.
var _AL_SCATTER_FLOOR = 0.05;

ALand.core.acoustics = {

  //MIRROR of echo-engine Echo.core.medium.MATERIALS — keep values byte-identical.
  //
  //── THE WIND BLOCK (additive) ───────────────────────────────────────────────────────────
  //The other three properties say what a surface does to sound ARRIVING at it. This one says
  //what sound it MAKES when wind blows over it. Same table, because it is the same painted
  //surface behind the same `surfaceType` tag — a second table would be a second thing to keep
  //in lockstep with echo, and one is already enough.
  //
  //  dMm       characteristic shed-element diameter, MILLIMETRES. Sets the aeolian tone:
  //            a cylinder in a flow sheds vortices at the Strouhal frequency f = St·U/d, and
  //            St ≈ 0.2 across the whole Reynolds range that matters here — so f = 200·U/dMm
  //            Hz. A 1.2 mm pine needle sings at 917 Hz in a 5.5 m/s breeze and at 2 kHz in a
  //            gale. THE PITCH RISES WITH THE WIND, and that is most of what makes wind sound
  //            like wind rather than like noise.
  //  spreadOct octaves of spread around that peak, because a canopy has a DISTRIBUTION of
  //            diameters rather than one. Narrow reads as a whistle, wide as a hiss.
  //  rustle    0..1 — the fraction of the energy that is impulsive CONTACT rather than tonal
  //            shedding. This is the pine/oak split as much as the spectrum is: needles are
  //            stiff and barely touch (0.15), broad leaves flutter and slap each other (0.85).
  //            It drives the envelope SKEW and the modulation-rate lobe, not the spectrum.
  //  tilt      dB/octave slope of the broadband floor that the rustle fraction rides on.
  //  level0    RELATIVE amplitude at the 5.5 m/s reference speed; 1.0 is the loudest row.
  //  speedExp  pressure exponent in U. An aeolian tone is DIPOLE radiation: power goes as U⁶,
  //            so pressure goes as U³. That steepness is not a tuning choice and it is why
  //            wind noise does not fade up gently — it takes off. Contact rustle is shallower
  //            (~2.4): the impact RATE grows with speed, but each impact is bounded by how far
  //            a leaf can actually travel.
  //  contactHz THE RHYTHM. Where the impulsive energy sits on the modulation-rate axis — how
  //            BUSY the contact is, as distinct from what pitch it is. An oak is dense and fast
  //            (25 Hz, many small leaves brushing); a palm is sparse and slow (9 Hz, a few big
  //            leaflets knocking); sand hisses very fine and fast (50 Hz).
  //  creak     0..1, how much this surface STICK-SLIPS when a trunk of it is bent — see
  //            core/wind-creak. Wood does; a monocot column like a palm does not; grass has no
  //            trunk at all. A multiplier rather than a flag so it can also scale the strength.
  //
  //⚠⚠ `contactHz` WAS A CONSTANT AND THAT WAS A REAL HOLE. Every row shared one hardcoded
  //25 Hz contact lobe, so each row had its own SPECTRUM but they all had the same RHYTHM. That
  //looked fine until a palm was asked for, and then it was measured: an oak descriptor and a
  //palm descriptor land 0.20 octaves apart in spectral centroid — indistinguishable — because
  //once `rustle` is high the broadband floor swamps the Strouhal peak entirely. What actually
  //separates a palm's dry CLATTER from an oak's RUSH is the rate, and the model had no way to
  //say it. Rhythm was doing more work than the spectrum, and only the spectrum was authorable.
  //
  //⚠ THE PHYSICS IS FITTED; THE ROWS ARE ESTIMATES. The Strouhal relation and the U⁶ dipole
  //law are textbook and are not the part to doubt. `dMm`, `rustle` and `level0` per row are
  //estimates, and they are exactly what tests/test-wind-sound measures rather than asserts.
  TABLE: {
    //Bare rock in the open is very nearly SILENT, and saying so here is the point: what makes
    //rock sing is gaps, edges and cavities, which is geometry nothing in this repo analyses.
    //A whistling gorge is an authored emitter, not a row in this table.
    rock:    {low: 0.02, mid: 0.03, high: 0.04, scattering: 0.60, transmission: {low: 0.00, mid: 0.00, high: 0.00}, //rough outcrop: hard but diffusing
              wind: {dMm: 40.0, spreadOct: 3.0, rustle: 1.0, tilt: -1.5, level0: 0.1, speedExp: 2.5, contactHz: 35, creak: 0.0}},
    stone:   {low: 0.02, mid: 0.03, high: 0.05, scattering: 0.15, transmission: {low: 0.00, mid: 0.00, high: 0.00}, //dressed/flat: the slapback surface
              wind: {dMm: 40.0, spreadOct: 3.0, rustle: 1.0, tilt: -1.2, level0: 0.08, speedExp: 2.5, contactHz: 35, creak: 0.0}},
    //Saltation — grains bouncing — is a THRESHOLD process that barely starts below ~6 m/s.
    //No threshold knob: speedExp 2.8 already leaves it inaudible in a light breeze.
    sand:    {low: 0.15, mid: 0.40, high: 0.60, scattering: 0.35, transmission: {low: 0.00, mid: 0.00, high: 0.00},
              wind: {dMm: 0.5, spreadOct: 3.0, rustle: 0.9, tilt: -2.0, level0: 0.35, speedExp: 2.8, contactHz: 50, creak: 0.0}},
    soil:    {low: 0.15, mid: 0.45, high: 0.65, scattering: 0.40, transmission: {low: 0.00, mid: 0.00, high: 0.00},
              wind: {dMm: 1.5, spreadOct: 3.0, rustle: 0.95, tilt: -3.0, level0: 0.2, speedExp: 2.6, contactHz: 35, creak: 0.0}},
    //⚠ dMm is the blade EDGE, not the blade WIDTH. A 4 mm blade would sing at 275 Hz, which is
    //a hum; what a meadow actually does is hiss, because the shedding happens off the thin
    //edge. Same trap as `L = h` in the wind field — the obvious length is the wrong one.
    grass:   {low: 0.20, mid: 0.55, high: 0.75, scattering: 0.08, transmission: {low: 0.00, mid: 0.00, high: 0.00}, //absorbs, does not diffuse — see echo's note
              wind: {dMm: 0.8, spreadOct: 1.8, rustle: 0.5, tilt: -3.0, level0: 0.55, speedExp: 2.7, contactHz: 30, creak: 0.0}},
    moss:    {low: 0.35, mid: 0.70, high: 0.90, scattering: 0.55, transmission: {low: 0.00, mid: 0.00, high: 0.00}, //soft, dark, dead
              wind: {dMm: 2.0, spreadOct: 3.0, rustle: 1.0, tilt: -3.5, level0: 0.1, speedExp: 2.5, contactHz: 20, creak: 0.0}},
    snow:    {low: 0.45, mid: 0.75, high: 0.90, scattering: 0.45, transmission: {low: 0.05, mid: 0.02, high: 0.00},
              wind: {dMm: 0.6, spreadOct: 2.6, rustle: 0.85, tilt: -1.5, level0: 0.2, speedExp: 3.0, contactHz: 50, creak: 0.0}},
    //A trunk is 60 mm+ and sheds at ~18 Hz, which is below hearing — so a bare wooden thing
    //makes no tone at all and everything it does make is the broadband floor.
    wood:    {low: 0.10, mid: 0.10, high: 0.12, scattering: 0.25, transmission: {low: 0.30, mid: 0.20, high: 0.10}, //the thin-wall bass leak
              wind: {dMm: 60.0, spreadOct: 2.0, rustle: 1.0, tilt: -2.5, level0: 0.1, speedExp: 2.5, contactHz: 20, creak: 1.0}},
    //THE PINE WHISPER. Stiff needles that shed cleanly and hardly touch each other: a narrow,
    //rising tone with almost no impulsive content. Acoustically it is the opposite of oak,
    //which is why one `foliage` row could never have carried both.
    needleleaf: {low: 0.12, mid: 0.45, high: 0.75, scattering: 0.80, transmission: {low: 0.85, mid: 0.60, high: 0.35},
              wind: {dMm: 1.2, spreadOct: 1.3, rustle: 0.15, tilt: -3.0, level0: 0.8, speedExp: 3.0, contactHz: 30, creak: 0.9}},
    //THE RUSTLE. Flat blades that flutter and slap: broad, impulsive, strongly skewed, and
    //shallower in speed than a tone because a leaf can only travel so far.
    broadleaf: {low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: {low: 0.85, mid: 0.60, high: 0.35},
              wind: {dMm: 4.0, spreadOct: 2.2, rustle: 0.85, tilt: -2.5, level0: 1.0, speedExp: 2.4, contactHz: 25, creak: 1.0}},
    //THE CLATTER, and a genuine THIRD process rather than a blend of the two above. A frond is
    //PINNATE — a stiff rachis carrying long flat leaflets in a comb — so the shedding element
    //is a ~10 mm leaflet edge, an order of magnitude off a needle. But the spectrum is NOT
    //where it differs: measured, a palm and an oak descriptor sit 0.20 octaves apart, because
    //at rustle 0.8 the broadband floor swamps the tone. What makes a palm a palm is contactHz
    //— sparse, dry, discrete knocks at 9 Hz against an oak's dense rush at 25.
    //⚠ AND IT DOES NOT CREAK. A palm trunk is a fibrous monocot column: it bends without the
    //stick-slip release that makes wood complain. Same for bamboo and for anything else that
    //is tall and flexible without being woody.
    palm:    {low: 0.10, mid: 0.38, high: 0.65, scattering: 0.75, transmission: {low: 0.88, mid: 0.65, high: 0.40},
              wind: {dMm: 10.0, spreadOct: 2.4, rustle: 0.8, tilt: -2.0, level0: 0.95, speedExp: 2.3, contactHz: 9, creak: 0.0}},
    //The un-split canopy — what everything vegetal resolves to when nobody has said which it
    //is. Deliberately BETWEEN the two above rather than equal to either, so an unauthored
    //world sounds plausible instead of sounding confidently like the wrong tree.
    foliage: {low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: {low: 0.85, mid: 0.60, high: 0.35}, //hedges barely block, bass least
              wind: {dMm: 2.5, spreadOct: 2.2, rustle: 0.6, tilt: -3.0, level0: 0.9, speedExp: 2.6, contactHz: 20, creak: 0.85}},
    //⚠ a-water owns wind-over-water — waves, whitecaps, shore lapping, all of it. This row is
    //only what the ground sampler needs when the listener is standing at the edge of a puddle.
    water:   {low: 0.01, mid: 0.02, high: 0.02, scattering: 0.10, transmission: {low: 0.02, mid: 0.01, high: 0.01}, //flat + huge impedance mismatch
              wind: {dMm: 1.0, spreadOct: 3.0, rustle: 0.95, tilt: -2.0, level0: 0.15, speedExp: 3.0, contactHz: 45, creak: 0.0}},
    'default': {low: 0.10, mid: 0.20, high: 0.30, scattering: 0.40, transmission: {low: 0.10, mid: 0.05, high: 0.02},
              wind: {dMm: 2.0, spreadOct: 2.6, rustle: 0.9, tilt: -2.5, level0: 0.15, speedExp: 2.6, contactHz: 25, creak: 0.0}}
  },

  //Ordered list for editor dropdowns; 'default' last (the fallback / "unset" choice).
  //⚠ ADDITIVE, and 'needleleaf'/'broadleaf' were appended rather than replacing 'foliage':
  //every world authored before the split still says 'foliage' and must keep resolving.
  SURFACE_TYPES: ['rock', 'stone', 'sand', 'soil', 'grass', 'moss', 'snow', 'wood',
                  'needleleaf', 'broadleaf', 'palm', 'foliage', 'water', 'default'],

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
  //relief), tileM = the tile's world period in metres. Pure math (Node-testable); the
  //canvas sampling that produces heightGrid lives editor-side.
  //
  //MIRROR of TextureBuilder's derive.scattering_from_height — the two must agree to the
  //last decimal, which is why every band is rounded to 2dp BEFORE the mean (Math.round
  //and Python's math.floor(x+0.5) break halves the same way, so the values match).
  //This is NOT a degraded fallback: a material that never went through TextureBuilder
  //must get the same answer here, so pass the FULL-resolution grid and let this function
  //do its own pre-filtering, exactly as the Python does. Handing it a pre-downsampled
  //grid is the bug described under THE TWO GRIDS below.
  //
  //TWO MEASUREMENTS, NOT ONE. The diffuser literature splits it the same way: relief
  //DEPTH sets the frequency at which scattering switches on, and how much of the surface
  //is modulated sets how strong it gets there.
  //
  //  magnitude  RMS real-world slope → a saturating map into [0.05, 0.9]; past ~0.6
  //             (≈31°) a surface diffuses everything it does not absorb. This was the
  //             whole estimate until 2026-07; it is now half of it.
  //  onset      RMS relief HEIGHT σ against wavelength, via the Rayleigh parameter
  //             Ra = 2·k·σ at normal incidence (k = 2πf/c). The scattered energy fraction
  //             off a Gaussian-rough surface is 1 − exp(−Ra²) — the Kirchhoff /
  //             Beckmann-Spizzichino coherent component, which is EXACTLY the quantity
  //             ISO 17497-1 defines s to be: the fraction of reflected energy leaving the
  //             specular direction. Not a tuned curve.
  //
  //Why this matters: slope alone is frequency-blind, so a height map full of centimetre
  //relief with steep local gradients used to saturate to 0.90 "fully diffusing" — but
  //250 Hz is 1.37 m of wavelength and cannot see a 3 cm bump. The bake spends that number
  //on every ray (echoDensity → the specular/diffuse branch probability), so the old
  //estimate manufactured bass scattering that was not physically there. The classic
  //Rayleigh threshold σ > λ/8 wants 171 mm of RMS relief at 250 Hz and 11 mm at 4 kHz.
  //
  //σ is the RMS DEVIATION, not peak-to-trough — a factor of ~5, and the one place this is
  //easy to get badly wrong. Cross-check: λ/8 at 1 kHz is 43 mm, and the diffuser rule of
  //thumb is "tens of centimetres of structural depth to scatter at 1 kHz". Those agree,
  //because structural depth runs 4–6× σ on a natural surface.
  //
  //THE TWO GRIDS. The two measurements want OPPOSITE pre-filtering, and sharing one grid
  //between them was a real bug (fixed 2026-08-01):
  //
  //  slope needs it.   RMS slope has no resolution-independent value on a natural surface
  //                    — differentiate a 2048px grass map at 0.68 mm spacing and it reports
  //                    RMS slope 20 (≈87°), which is JPEG noise, not terrain. So slope is
  //                    measured on a grid of `cellM` cells, which is also what makes a
  //                    1024 and a 2048 build of the same material agree.
  //  σ must NOT.       Beckmann-Spizzichino puts the wavelength dependence INSIDE
  //                    1 − exp(−Ra²). Pre-filtering the relief at a fixed cell applies a
  //                    second, cruder cutoff on top and double-counts it. Symptoms when it
  //                    was shared: a grass map's σ fell 1.54 cm → 0.34 cm, and σ varied
  //                    with `tiling` even though the gate depends only on relief HEIGHT.
  //
  //`cellM` omitted means no pre-filter — source resolution for both, which the
  //cross-language conformance cases use so the physics is pinned with no resampling in
  //between at all.
  deriveScattering: function(heightGrid, n, dispScaleM, tileM, cellM){
    if(!heightGrid || !n || n < 2 || !(dispScaleM > 0) || !(tileM > 0)) return null;

    //σ at FULL resolution — deviation about the mean, in metres. The mean height of a tile
    //is a datum, not a feature: shifting it must not change how the surface sounds.
    var hSum = 0, hSumSq = 0, i, total = n * n;
    for(i = 0; i < total; i++){ var v = heightGrid[i]; hSum += v; hSumSq += v * v; }
    var mean = hSum / total;
    var variance = Math.max(0, hSumSq / total - mean * mean);
    var sigmaM = Math.sqrt(variance) * dispScaleM;

    //Slope on the acoustic grid instead.
    var g = _alSlopeGrid(heightGrid, n, tileM, cellM);
    var sn = g.n, grid = g.grid, cell = tileM / sn, slopeSq = 0, count = 0;
    for(var y = 0; y < sn; y++){
      for(var x = 0; x < sn; x++){
        //Forward differences with wrap (tiles repeat, so the seam gradient is real).
        var h  = grid[y * sn + x];
        var hx = grid[y * sn + ((x + 1) % sn)];
        var hy = grid[((y + 1) % sn) * sn + x];
        var gx = (hx - h) * dispScaleM / cell;
        var gy = (hy - h) * dispScaleM / cell;
        slopeSq += gx * gx + gy * gy;
        count++;
      }
    }
    if(!count) return null;
    var rmsSlope = Math.sqrt(slopeSq / count);

    var magnitude = _AL_SCATTER_FLOOR + 0.85 * Math.min(1, rmsSlope / 0.6);
    var total = 0;
    for(var b = 0; b < _AL_SCATTER_BANDS_HZ.length; b++){
      var ra = 4 * Math.PI * _AL_SCATTER_BANDS_HZ[b] * sigmaM / _AL_SPEED_OF_SOUND;
      //min() only guards the exponential from underflowing on very rough surfaces.
      var gate = 1 - Math.exp(-Math.min(ra * ra, 60));
      total += Math.round(Math.max(_AL_SCATTER_FLOOR, magnitude * gate) * 100) / 100;
    }
    //A plain mean over the rating octaves: the bake applies one specular/diffuse split to
    //all bands at once, so there is no weighting available to it that would justify a
    //cleverer collapse, and an unweighted mean is the one a reader can redo by hand.
    return Math.round(total / _AL_SCATTER_BANDS_HZ.length * 100) / 100;
  }
};

//The grid RMS SLOPE is measured on: one texel per `cellM` real metres. Returns
//{grid, n} — the source grid untouched when no pre-filter applies.
//
//MIRROR of TextureBuilder's derive._slope_grid, and the reason that one box-averages over
//an integer factor rather than using a good resampler: Pillow's LANCZOS cannot be
//reimplemented here to the last bit, and an unreproducible pre-filter would make this path
//quietly disagree with the tool. Averaging an integer block is the same arithmetic in both
//languages. It also does not ring — LANCZOS overshoots at every edge and so INVENTS slope,
//the one quantity being measured.
//
//Never upsamples: a 32px height map has no more detail at 64px, and interpolating some
//would invent slope that was never measured.
function _alSlopeGrid(heightGrid, n, tileM, cellM){
  if(cellM == null || !(cellM > 0)) return { grid: heightGrid, n: n };
  //Floor of 8: below that the wrapping forward differences start comparing a texel against
  //most of the tile, which measures nothing useful.
  var targetN = Math.max(8, Math.round(tileM / cellM));
  if(targetN >= n) return { grid: heightGrid, n: n };

  var factor = Math.floor(n / targetN), outN = Math.floor(n / factor);
  var out = new Float64Array(outN * outN), inv = 1 / (factor * factor);
  for(var y = 0; y < outN; y++){
    for(var x = 0; x < outN; x++){
      var sum = 0;
      for(var dy = 0; dy < factor; dy++){
        var row = (y * factor + dy) * n + x * factor;
        for(var dx = 0; dx < factor; dx++) sum += heightGrid[row + dx];
      }
      out[y * outN + x] = sum * inv;
    }
  }
  return { grid: out, n: outN };
}

function _alAcousticsClamp01(v){ v = +v; if(!(v >= 0)) return 0; return v > 1 ? 1 : v; }

//Absorption override from either acoustic shape: v2 nested {absorption:{…}} wins, else the
//original flat {low,mid,high} (only when at least one band is actually set).
function _alAcousticAbsOverride(a){
  if(!a || typeof a !== 'object') return null;
  if(a.absorption && typeof a.absorption === 'object') return a.absorption;
  if(a.low != null || a.mid != null || a.high != null) return a;
  return null;
}
