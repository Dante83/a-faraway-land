//Noise — POINTWISE fBm terrain roughening brush.
//
//Adds fractal Brownian motion (fBm) value-noise relief under the brush. The
//noise is sampled in world space so painting the same spot twice always reads
//the same value (deterministic; no Math.random). Use it to roughen flat areas,
//break up artificial-looking slopes, or lay in fine highland texture.
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) returns the ABSOLUTE new normalized height in [0,1]; the engine
//  clamps. ctx = { current, worldX, worldZ, falloff, strength, sign, params,
//  stroke }. strength and falloff are both in [0,1]. sign is +1 normally, -1
//  when the user inverts (Shift) — inverted noise smooths by subtracting the
//  same bumps it would add, which is a useful anti-noise direction.
//
//PARAMS:
//  frequency  — noise cells per 256 world units at the base octave. Higher
//               values produce finer, tighter grain. Default 12.
//  octaves    — fBm layers to sum (1..8). Each layer doubles frequency and
//               halves amplitude. Default 4.
//  seed       — integer seed that shifts the hash domain so different seeds
//               produce different noise fields over the same terrain. Default
//               1024.
//
//AMPLITUDE:
//  AMP = 0.05 (normalized). At full strength + full falloff, the centre of a
//  dab moves by up to ±0.05 of the vertical range. For a 220 m range that is
//  ±11 m — enough to roughen without blowing out elevations.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){

  //Smoothstep fade — identical polynomial used by the brush engine for falloff,
  //applied here to the fractional noise coordinates so the value-noise has no
  //visible lattice seams.
  function fade(t){
    return t * t * (3 - 2 * t);
  }

  //Deterministic integer hash for one 2-D lattice corner.
  //  ix, iz : integer lattice coordinates (may be negative)
  //  seed   : integer seed from params
  //Returns a float in [0, 1].
  //
  //Mixing strategy: combine the three integers with multiply-xor-shift steps
  //that avalanche bits well at low cost. All arithmetic is done in 32-bit
  //unsigned space via |0 truncation + >>>0 (unsigned right-shift) to keep
  //JavaScript from promoting to float64 and breaking the integer pattern.
  function hash2(ix, iz, seed){
    //Fold inputs into a single 32-bit unsigned accumulator.
    var h = (Math.imul(ix, 73856093) ^ Math.imul(iz, 19349663) ^ Math.imul(seed, 83492791)) >>> 0;
    //Two rounds of xor-shift mixing to spread the bits.
    h = (h ^ (h >>> 16)) >>> 0;
    h = Math.imul(h, 0x45d9f3b) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    //Normalize to [0, 1].
    return h / 0xFFFFFFFF;
  }

  //Single-octave 2-D value noise at fractional coordinates (fx, fz).
  //  ix0/iz0 : integer lattice base (floor of fx/fz)
  //  ux/uz   : fractional parts in [0,1]
  //Bilinearly interpolates the four surrounding lattice corner hashes with a
  //smoothstep fade so the field is C1 continuous (no kinks at cell edges).
  function valueNoise(ix0, iz0, ux, uz, seed){
    var ix1 = ix0 + 1;
    var iz1 = iz0 + 1;
    var sx = fade(ux);
    var sz = fade(uz);
    var v00 = hash2(ix0, iz0, seed);
    var v10 = hash2(ix1, iz0, seed);
    var v01 = hash2(ix0, iz1, seed);
    var v11 = hash2(ix1, iz1, seed);
    //Bilinear interpolation: mix along X at each Z row, then mix along Z.
    var vz0 = v00 + sx * (v10 - v00);
    var vz1 = v01 + sx * (v11 - v01);
    return vz0 + sz * (vz1 - vz0);
  }

  //Full-amplitude normalization factor for fBm with `octaves` layers each at
  //half the previous amplitude: sum of 1 + 0.5 + 0.25 + … = 2*(1 - 0.5^n).
  //Dividing by this keeps the raw fBm output in [0, 1] regardless of octave
  //count, then we re-centre to [-1, 1] in value().
  function maxAmplitude(octaves){
    var s = 0, a = 1;
    for(var i = 0; i < octaves; i++){ s += a; a *= 0.5; }
    return s;
  }

  //Maximum amplitude scalar applied before adding to current height.
  //0.05 of the normalized range is enough for pleasant roughening without
  //extreme cliffs at full strength. The UI strength param scales this further.
  var AMP = 0.05;

  ALand.runtime.tools.registry.register({
    id: 'noise',
    label: 'Noise',

    params: {
      frequency: 12,    //noise cells per 256 world units (higher = finer grain)
      octaves:   4,     //fBm layers 1..8
      seed:      1024   //integer hash domain seed
    },

    value: function(ctx){
      var p          = ctx.params;
      var octaves    = Math.max(1, Math.min(8, p.octaves | 0));
      var seed       = p.seed | 0;
      //cellsPerUnit: how many lattice cells span one world unit.
      //frequency=12 + scale=256 means 12 cells per 256 units = 0.046875 c/wu.
      var cellsPerUnit = p.frequency / 256.0;

      //fBm summation: accumulate octaves at doubling frequency, halving amplitude.
      var wx = ctx.worldX * cellsPerUnit;
      var wz = ctx.worldZ * cellsPerUnit;
      var value = 0;
      var amplitude = 1;
      var freq = 1;
      for(var o = 0; o < octaves; o++){
        var fx = wx * freq;
        var fz = wz * freq;
        //Integer lattice base and fractional offsets.
        var ix0 = Math.floor(fx);
        var iz0 = Math.floor(fz);
        var ux  = fx - ix0;
        var uz  = fz - iz0;
        value += valueNoise(ix0, iz0, ux, uz, seed + o * 127) * amplitude;
        freq      *= 2;
        amplitude *= 0.5;
      }

      //Normalize to [0,1] then re-centre to [-1, 1] so noise raises AND lowers.
      var normalized = value / maxAmplitude(octaves);  //[0,1]
      var centred    = normalized * 2 - 1;             //[-1,1]

      //Apply: additive delta weighted by strength, falloff, and AMP.
      //sign flips to -1 on Shift so the same noise subtracts bumps (smoothing).
      return ctx.current + ctx.sign * centred * ctx.strength * ctx.falloff * AMP;
    }
  });

})();
