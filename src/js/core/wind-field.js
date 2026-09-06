//core/wind-field — the wind a blade of grass actually feels.
//
//WHY THIS EXISTS, AND WHY IT IS NOT A WEATHER MODEL. the-cloud-factory simulates a
//192 x 192 km synoptic domain at 1 km. A world here is about 4 km across, which is sixteen
//of those cells out of thirty-six thousand — so across a whole world that model is very
//nearly UNIFORM. It can say "the wind is 6 m/s from the south-west and it is gusty today";
//it cannot say anything about the metre-scale structure that makes a treeline ripple, and
//it never will, because that structure is two orders of magnitude below its grid.
//
//So the division of labour is not a compromise, it is where the information actually is:
//
//    a weather model  ->  a few scalars, varying over hours    (mean wind, gustiness)
//    this file        ->  all the structure, in space and time (the gust field, terrain)
//
//THE SEAM. Everything here is driven by `state(t)`, which returns the mean wind and the
//gust factor and nothing else. Today those come from `diurnal()` below — a local, seeded,
//deterministic day. Later they can come from the-cloud-factory's worker sampling the
//world's location, and NOTHING ELSE IN THIS FILE CHANGES, because the turbulence and the
//terrain response never depended on where the two numbers came from. Pass `opts.state` a
//function and it is used instead of the built-in day; that is the whole integration.
//
//Deliberately NOT depending on the-cloud-factory. The noise below is a faithful port of its
//core/Noise.js — same hash, same lattice period, same per-octave rotation — because if layer
//D ever does land there the two fields should be the same family. But the dependency runs
//one way and only as a copy, so a-faraway-land builds and ships with no weather model at all.
//
//THE PARITY THAT MATTERS is between this file and glsl/wind/wind.glsl, not between this file
//and any other repo. Grass is animated per-vertex in a shader; footstep audio, cloth and
//physics ask on the CPU; if the two disagree, a bush leans one way and sounds like the other.
//That is why the advection offset is reduced to a small wrapped phase HERE, in f64, and
//handed to the shader as a uniform. A shader must never be given raw `time`: at 30 fps a
//f32 clock has lost sub-second resolution within a day, and the field visibly freezes.
//
//WHAT THIS DOES NOT MODEL. No thermals or slope winds of its own (they belong to a weather
//model and this file takes them as input). No wakes behind individual trees — sheltering is
//from TERRAIN only, at tens of metres, not from the vegetation the wind is blowing. No
//stability-dependent profile beyond a crude day/night switch on the turbulence intensity.
//Nothing here conserves mass; it is a kinematic field, not a solver, and it is meant to be.
//
//Pure ES5, no THREE, no DOM, no terrain classes — Node-testable like core/acoustics.js.
//Terrain arrives as an injected `sampleHeight(x, z)`, the same shape ObjectShaping and
//NavmeshQueryCore already take, so this file never learns how the ground is stored.

ALand.core = ALand.core || {};

(function(){

  //--- noise ---------------------------------------------------------------------------
  //Ported from the-cloud-factory core/Noise.js. Keep it bit-identical to glsl/wind/wind.glsl
  //or the CPU and the shader will disagree; tests/test-wind/wind.test.js is what says so.

  var INV_2_32 = 2.3283064365386963e-10;

  //256 lattice cells. At a 60 m gust scale that is 15 km, and the tile does not exist in
  //world space anyway because each octave carries its own rotation, so the octaves never
  //repeat together. Its only job is to keep the ADVECTED coordinate small forever.
  var PERIOD = 256;
  var PERIOD_MASK = PERIOD - 1;
  var MAX_OCTAVES = 8;

  function hash2i(x, y, seed){
    x = x & PERIOD_MASK; y = y & PERIOD_MASK;
    var h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b);
    h = h >>> 0;
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return (h >>> 0) * INV_2_32;
  }

  function fade(t){ return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }

  function value2d(x, y, seed){
    var xi = Math.floor(x), yi = Math.floor(y);
    var xf = x - xi, yf = y - yi;
    var u = fade(xf), v = fade(yf);
    var a = hash2i(xi,     yi,     seed);
    var b = hash2i(xi + 1, yi,     seed);
    var c = hash2i(xi,     yi + 1, seed);
    var d = hash2i(xi + 1, yi + 1, seed);
    var ab = a + (b - a) * u;
    var cd = c + (d - c) * u;
    return ab + (cd - ab) * v;
  }

  //Per-octave rotation, applied to the BASE coordinate rather than accumulated, so each
  //octave's coordinate can be reduced modulo the lattice independently of the others. It has
  //to be independent: the rotation is irrational, so one reduction cannot serve them all.
  var ROT_C = 0.8775825619, ROT_S = 0.4794255386;
  var OCTAVE_ROT = (function(){
    var t = new Float64Array(MAX_OCTAVES * 2), c = 1.0, s = 0.0;
    for(var o = 0; o < MAX_OCTAVES; o++){
      t[o * 2] = c; t[o * 2 + 1] = s;
      var nc = c * ROT_C - s * ROT_S;
      s = c * ROT_S + s * ROT_C;
      c = nc;
    }
    return t;
  })();

  //THE OCTAVE GAIN IS NOT 0.5, AND THE DIFFERENCE IS THE WHOLE POINT OF USING FBM HERE.
  //
  //Atmospheric turbulence in the inertial subrange has the Kolmogorov energy spectrum
  //E(k) ~ k^(-5/3). An fbm whose frequency doubles each octave reproduces a spectral slope
  //of log2(gain) in amplitude, so matching -5/6 in amplitude (which is -5/3 in energy) needs
  //
  //    gain = 2^(-5/6) = 0.5612
  //
  //not the 0.5 that fbm defaults to everywhere. It sounds like a rounding difference and it
  //is not: 0.5 is a -2 energy slope, which puts too little energy in the large eddies, and
  //the field reads as fizzy high-frequency shimmer rather than as gusts arriving. The large
  //scales are exactly what makes wind look like wind.
  var KOLMOGOROV_GAIN = 0.56123102415;

  //AN FBM'S OUTPUT IS NOT UNIT VARIANCE, AND PRETENDING IT IS MAKES THE WHOLE WORLD TOO CALM.
  //
  //`advectedFbmPhased` returns roughly [0,1) and the caller centres it to [-1,1] — but the
  //standard deviation of that centred value is 0.252 at five octaves, not 1. So a caller
  //writing `speed = mean * (1 + intensity * along)` delivers a quarter of the gustiness it
  //asked for, and `turbulenceIntensity` silently stops meaning turbulence intensity.
  //
  //Worse, the factor MOVES WITH THE OCTAVE COUNT — measured 0.449 at one octave, 0.252 at five,
  //0.241 at eight — so adding an octave for detail quietly makes the world calmer. That is
  //exactly the kind of drift that never shows up as a bug report, only as "the wind feels weak".
  //
  //Derived rather than tabulated. The octaves are near-independent, so the variance of the sum
  //is the sum of their variances: with amplitudes a_k = gain^k and the fbm's own normaliser
  //Σa_k, the centred output's sd is SD1 * sqrt(Σa_k²) / Σa_k. Agrees with measurement to 0.26%
  //at every octave count from 1 to 8.
  //
  //SD1 is the sd of ONE centred octave of this value noise, measured over 40k samples. It is a
  //property of the lattice and the quintic fade, not of anything tunable.
  var FBM_SD1 = 0.4487;

  function fbmUnitScale(octaves){
    var s = 0, ss = 0, a = 1;
    if(octaves > MAX_OCTAVES) octaves = MAX_OCTAVES;
    for(var k = 0; k < octaves; k++){ s += a; ss += a * a; a *= KOLMOGOROV_GAIN; }
    return s / (FBM_SD1 * Math.sqrt(ss));
  }

  function wrapPhase(distance, cellSize){
    var period = PERIOD * cellSize;
    return distance - Math.floor(distance / period) * period;
  }

  //Taylor's frozen-turbulence hypothesis: build ONE spatial field and advect it downwind at
  //the mean speed, rather than giving every point its own time series.
  //
  //Two things fall out and both matter more than they sound. Spatial coherence: a gust is a
  //coherent blob, so it crosses trees IN SEQUENCE and sweeps visibly through a treeline
  //instead of shaking each one independently. And the temporal spectrum: advection maps
  //wavenumber to frequency as f = U k, so getting the SPATIAL slope right gives every
  //stationary observer the right TEMPORAL spectrum, with no filters and no per-agent state.
  //`offsetX/offsetZ` are metres the field has been carried, NOT wind * time. The distinction
  //is the difference between a field that flows and one that teleports.
  //
  //The obvious form is `displacement = wind * elapsed`, and it is wrong the moment the mean
  //wind changes: at noon on day one, `elapsed` is 43200 s, so a mean wind that shifts by a
  //tenth of a metre per second moves the whole field 4.3 km sideways in a single frame -
  //seventy lattice cells at a 60 m gust scale. Every gust in the world jumps at once. The
  //displacement has to be the INTEGRAL of the wind over time, which is continuous by
  //construction however the wind wanders. windDisplacement() below does the integrating.
  function advectionPhasesFromOffset(offsetX, offsetZ, scaleM, octaves, out){
    if(octaves > MAX_OCTAVES) octaves = MAX_OCTAVES;
    var inv = 1.0 / scaleM, freq = 1.0;
    var dx = -offsetX * inv, dy = -offsetZ * inv;
    for(var o = 0; o < octaves; o++){
      var c = OCTAVE_ROT[o * 2], s = OCTAVE_ROT[o * 2 + 1];
      out[o * 2]     = wrapPhase((dx * c - dy * s) * freq, 1.0);
      out[o * 2 + 1] = wrapPhase((dx * s + dy * c) * freq, 1.0);
      freq *= 2.0;
    }
    return out;
  }

  //Kept because it is the form the-cloud-factory's core/Noise.js exports and the two should
  //stay recognisably the same function. Only correct for a CONSTANT wind - see above.
  function advectionPhases(windX, windZ, timeSeconds, scaleM, octaves, out){
    return advectionPhasesFromOffset(windX * timeSeconds, windZ * timeSeconds, scaleM, octaves, out);
  }

  //Evaluate with phases supplied. This is the form the shader mirrors, line for line.
  //Returns roughly [0,1); the caller centres it.
  function advectedFbmPhased(worldX, worldZ, scaleM, octaves, seed, phases){
    if(octaves > MAX_OCTAVES) octaves = MAX_OCTAVES;
    var inv = 1.0 / scaleM;
    var x = worldX * inv, y = worldZ * inv;
    var amplitude = 1.0, total = 0.0, norm = 0.0, freq = 1.0;
    for(var o = 0; o < octaves; o++){
      var c = OCTAVE_ROT[o * 2], s = OCTAVE_ROT[o * 2 + 1];
      total += value2d((x * c - y * s) * freq + phases[o * 2],
                       (x * s + y * c) * freq + phases[o * 2 + 1],
                       seed + o * 131) * amplitude;
      norm += amplitude;
      amplitude *= KOLMOGOROV_GAIN;
      freq *= 2.0;
    }
    return total / norm;
  }

  //--- the day -------------------------------------------------------------------------

  var DEG = Math.PI / 180.0;

  //Meteorological bearings live in [0, 360). Everything that leaves this module is
  //normalised, because a consumer blending two directions cannot tell -93 and 267 apart
  //by looking, and will get the short way round wrong exactly once.
  function normaliseBearing(deg){
    var d = deg % 360.0;
    return d < 0 ? d + 360.0 : d;
  }

  //Reference wind speed for scaleForHeight() when a caller supplies none. The scale is
  //chosen so gusts ARRIVE at the plant's own frequency, so it depends on how fast they
  //are travelling — see the long note on scaleForHeight().
  var SCALE_REF_SPEED_MS = 5.5;
  var MIN_TURBULENCE_SCALE_M = 0.15;

  var DEFAULTS = {
    //Mean wind at the reference height on a still night and on a windy afternoon, m/s.
    //These are the two numbers a weather model would replace.
    calmSpeedMs:     1.2,
    daySpeedMs:      5.5,
    //Meteorological bearing the wind comes FROM. 270 is a westerly.
    dirDeg:          270,
    //How far the direction wanders over a day, degrees. Real surface wind backs and veers
    //with the diurnal cycle; a perfectly fixed bearing reads as a wind tunnel.
    dirWanderDeg:    35,
    //Reference height the mean speed is quoted at, and the roughness of the ground. z0 is
    //0.03 m over short grass, 0.1 over rough pasture, 0.5-1.0 over forest.
    referenceHeightM: 10.0,
    roughnessM:       0.03,
    //Dominant eddy size. Roughly the height of the boundary layer's surface layer; 40-90 m
    //is the band that reads as "gusts" rather than as shimmer or as a slow heave.
    turbulenceScaleM: 60.0,
    octaves:          5,
    //THE GUST BAND — the large-scale structure you SEE as a wave crossing a meadow.
    //
    //It exists because a single Kolmogorov spectrum cannot deliver both waves and a ring, and
    //that is not a tuning failure, it is what -5/3 means: the large scales carry the energy, so
    //widening one fbm upward until it has 15 m structure drowns the plant's resonant octave to
    //nothing. Measured, sweeping the outer scale from 1x to 16x the resonant length takes the
    //wave coherence from under 1 m to 17 m and the ring from 18% of the motion to 0%. Monotone,
    //no sweet spot, pick one.
    //
    //So: two bands with independently chosen amplitudes, which is the mean + gust + turbulence
    //decomposition wind engineering has always used. This one is the gust.
    //
    //IT IS GLOBAL, not per plant — one scale, one phase set, shared by grass and canopy alike.
    //That is physically right (large-scale structure is a property of the boundary layer, not of
    //what is standing in it) and it is also the point: a single front passes over the whole
    //world at once, so grass and the treeline beyond it ripple TOGETHER. Per-plant gust fields
    //would give every species its own weather.
    //
    //AND IT IS QUASI-STATIC, which is what makes it nearly free. A 40 m gust arrives at 0.14 Hz;
    //a grass blade answers at 2.9 Hz and simply follows it. So it needs ONE evaluation, not the
    //16-tap convolution the resonant band needs — the whole gust band costs about 6% on top.
    gustScaleM:       40.0,
    //As a RATIO of turbulenceIntensity, so gusts calm down at night with everything else rather
    //than needing their own diurnal curve. 0.9 puts the wave envelope's coherence near 15 m with
    //25% banding contrast, while leaving the per-blade carrier incoherent under 1 m — a front
    //sweeping over shimmering blades, which is what a meadow does. Zero switches the band off.
    //
    //⚠ This RAISES the total turbulence intensity (0.17 and 0.15 in quadrature is 0.23) and that
    //is correct, not a fudge: the field previously modelled only the plant-resonant band, so
    //`turbulenceIntensity` was one band's worth of variance wearing the name of the total.
    gustIntensityRatio: 0.9,
    seed:             1337,
    //Terrain response. See shelterAt().
    terrainRadiusM:   120.0,
    speedUpPerSlope:  2.0,
    maxSpeedUp:       1.6,
    minShelter:       0.25,
    channelStrength:  0.7,
    //Length of a day in seconds of world time.
    dayLengthS:       86400.0,
    //THE SYNOPTIC SCALE - weather systems, not gusts. See synopticAt() for why this is seeded
    //noise rather than a Markov chain, and why it has to repeat.
    //
    //  synopticAmp     - how much the day's wind varies from day to day, as a fraction. 0.4
    //                    means a windy afternoon runs 0.6x to 1.4x of daySpeedMs depending on
    //                    the system overhead: 3.3 to 7.7 m/s at the default. A breeze either
    //                    way, which is the point - no hurricanes, just a world that is not the
    //                    same every morning. 0 switches the whole synoptic layer off and
    //                    restores the exactly-repeating day this file had before.
    //  synopticDirDeg  - how far the prevailing bearing swings between systems, degrees. This
    //                    is ON TOP of dirWanderDeg, which is the within-day backing and veering.
    //  synopticSystemDays - how long one weather system lasts. Two to four days is the real
    //                    synoptic band.
    //  synopticPeriodDays - after this the weather repeats EXACTLY. Not a physical quantity: it
    //                    is what lets displacement() stay a bounded table and a pure function of
    //                    time. Costs 1440 samples per day of period, so 12 days is ~230 KB.
    synopticAmp:        0.4,
    synopticDirDeg:     40.0,
    synopticSystemDays: 2.5,
    synopticPeriodDays: 12.0,
    //WORLD SECONDS PER REAL SECOND, and it exists because a metaverse runs its clock fast.
    //
    //⚠ ACCELERATING TIME MUST NOT ACCELERATE THE WIND. At 8x, the SUN should cross the sky eight
    //times faster and the day's breeze should build and fade eight times faster — those are
    //properties of the calendar. But the wind is 5 m/s, and 5 m/s is 5 m/s: gusts have to sweep
    //past at the rate the air is actually moving, or a fresh breeze looks like a hurricane while
    //still reporting 5 m/s to everything that reads it.
    //
    //So the two clocks split HERE, and only here. `state(t)` follows the world clock — mean
    //speed, direction, gustiness, all of them calendar things. The ADVECTION follows real time,
    //because Taylor's hypothesis moves the frozen field at the mean wind speed and that speed is
    //in metres per REAL second.
    //
    //The split is exact and stays deterministic, which matters: a stateful accumulator would
    //give two players different weather and would make the editor's timeline scrub jump the
    //field. Displacement is the integral of the wind over REAL time, and substituting the world
    //clock turns that into the day table divided by the scale —
    //
    //    integral_0^tReal U(hour(tau)) dtau  =  D(worldClock) / timeScale
    //
    //— so one division on a table that already exists. Its derivative is U per real second at
    //any scale, which is the whole requirement. Lags convert the other way: a plant's 0.3 s ring
    //is 0.3 REAL seconds, which is 0.3 * timeScale of world clock.
    timeScale:        1.0
  };

  //The diurnal cycle of surface wind, and it is a real mechanism rather than a shape.
  //
  //Near the ground the wind is SLOWEST just before dawn and fastest in the early afternoon.
  //That is not because the pressure gradient changes — it barely does — but because daytime
  //convection mixes the surface layer with the much faster air above it and drags momentum
  //down. At sunset the mixing dies, the surface layer decouples, and the wind at grass height
  //falls away to almost nothing while the air a few hundred metres up SPEEDS UP (the nocturnal
  //jet, which is the same momentum no longer being shared downward). Anything living in the
  //grass only feels the first half of that.
  //
  //So the driver is the surface heat flux, lagged: the mixed layer keeps deepening for a
  //couple of hours after peak insolation, which is why the windiest part of the afternoon is
  //nearer three o'clock than noon.
  var MIXING_LAG_H = 2.5;

  function mixingFraction(hourOfDay){
    var h = hourOfDay - 6.0 - MIXING_LAG_H;
    var s = Math.sin(Math.PI * h / 12.0);
    return s < 0 ? 0 : s;
  }

  //--- THE WEATHER ABOVE THE DAY --------------------------------------------------------
  //
  //The diurnal curve above is the same every day. Real weather is not: a run of blustery days
  //gives way to a still one, the prevailing bearing swings round, and none of it is fast. That
  //is the SYNOPTIC scale - weather systems, two to four days across - and this is the smallest
  //thing that produces it. It is a HOLD-OVER. `the-cloud-factory` will one day simulate this
  //properly and drive the sky with it; until then a world should not have identical weather
  //every day, and `state()` is the seam that makes replacing this a one-line change.
  //
  //⚠⚠ IT IS NOT A MARKOV CHAIN, AND THAT IS DELIBERATE. A chain is stateful: it steps from
  //where it was. Two players who joined at different times would then diverge, and scrubbing
  //the editor timeline backwards could not reproduce what it had just shown. Every other time-
  //varying thing in this file is a pure function of `t` for exactly that reason - see the note
  //on the displacement table. Seeded value noise over the day index is indistinguishable from a
  //slow random walk to look at, needs no state, and mean-reverts for free because noise is
  //bounded by construction: a windy week cannot compound into a gale the way an unclamped chain
  //can. It is also the same `hash2i` the turbulence uses, so it inherits the GLSL twin.
  //
  //⚠ IT IS EXACTLY PERIODIC over `synopticPeriodDays`, and that is load-bearing rather than a
  //simplification. The displacement table integrates the mean wind over one PERIOD and reuses
  //it forever; a field that never repeated would need a table that grew without bound. So the
  //noise lattice wraps, the table spans the whole period, and the weather repeats after (by
  //default) twelve days - long enough that nobody will meet the seam, short enough to table.
  //
  //Two octaves, so systems are not uniformly sized. Their sum is not uniformly distributed and
  //that is right: most days sit near the average and the extremes are rare, which is what
  //weather does.
  function value1dPeriodic(u, cells, seed){
    var i0 = Math.floor(u), f = u - i0;
    var a = hash2i(((i0 % cells) + cells) % cells, 0, seed);
    var b = hash2i((((i0 + 1) % cells) + cells) % cells, 0, seed);
    return a + (b - a) * fade(f);
  }

  //How many noise cells fit in the period. The author sets a period and a system length; the
  //lattice needs an integer, so the effective system length is periodDays/cells and may differ
  //slightly from what was asked. `synopticCells` reports what was actually used.
  //Capped at 128 because the second octave runs at 2x and `hash2i` masks its lattice to 256.
  function synopticCells(o){
    var n = Math.round((o.synopticPeriodDays || 0) / (o.synopticSystemDays || 1));
    if(!(n >= 2)) n = 2;
    return n > 128 ? 128 : n;
  }

  function synopticOn(o){
    return (o.synopticAmp > 0 || o.synopticDirDeg > 0) && o.synopticPeriodDays >= 1;
  }

  function synopticRaw(u, cells, sa, sb){
    return 0.667 * value1dPeriodic(u, cells, sa) +
           0.333 * value1dPeriodic(u * 2.0, cells * 2, sb);
  }

  //⚠⚠ MEASURE THE NOISE, NEVER ASSUME ITS STATISTICS. Two octaves of value noise have a mean of
  //0.5 and a range of [0,1] IN EXPECTATION OVER INFINITE CELLS. Over the five cells this
  //actually uses, one seed realises whatever it realises: the first cut came out with a mean of
  //1.079 and a range of 0.88-1.25, against a documented 0.6-1.4. Both halves matter. The mean
  //silently redefined `daySpeedMs` - ask for a 5.5 m/s afternoon and get 5.9, with every height
  //law in this file fitted through the old number. The range made `synopticAmp` mean nothing
  //like what its comment claimed.
  //
  //This file has made exactly this mistake before, and WIND.md records it: an fbm treated as
  //unit variance when its sd is 0.252. Same error, different octave count. So the period is
  //finite and known - just SCAN it, and map what is actually there onto what was asked for.
  //
  //The map sends the realised mean to 1.0 and the largest realised excursion to `amp`, so the
  //long-run mean wind is exactly `daySpeedMs` (the calibration all the plant laws assume) and
  //`amp` is a true bound that one day per period actually reaches.
  //
  //Cached per (seed, cells) - it is a property of the lattice, not of the time being asked for.
  //
  //⚠ THE SCAN MUST BE DENSER THAN THE THING IT IS BOUNDING. At 16 samples per cell the measured
  //extremum sat just inside the true one, so a `t` landing between two scan points produced a
  //multiplier a hair outside 1±amp and the bound test failed - correctly. 64/cell puts the
  //sampled extremum within a rounding error of the real one on a curve this smooth (two octaves,
  //fade-interpolated), and the clamp in synopticAt() makes the bound exact regardless. Belt and
  //braces on purpose: the scan makes the clamp never bind, the clamp makes the promise true.
  var SYN_CAL = {};
  function synopticCal(cells, sa, sb){
    var key = cells + ':' + sa + ':' + sb;
    var c = SYN_CAL[key];
    if(c) return c;
    var N = cells * 64, sum = 0, i, v, vals = new Float64Array(N);
    for(i = 0; i < N; i++){
      v = synopticRaw((i / N) * cells, cells, sa, sb);
      vals[i] = v; sum += v;
    }
    var mean = sum / N, dev = 0;
    for(i = 0; i < N; i++){ var d = Math.abs(vals[i] - mean); if(d > dev) dev = d; }
    c = { mean: mean, dev: dev > 1e-9 ? dev : 1 };
    SYN_CAL[key] = c;
    return c;
  }

  //The weather system at this moment, as a multiplier on the day's wind and an offset on its
  //bearing. A pure function of world time. speedMul is floored well above zero - a synoptic lull
  //is a still day, never a vacuum, and the floor also keeps `displacement()` monotone.
  function synopticAt(timeSeconds, o){
    if(!synopticOn(o)) return { speedMul: 1, dirDeg: 0 };
    var cells = synopticCells(o);
    var days  = timeSeconds / o.dayLengthS;
    var u     = (days / o.synopticPeriodDays) * cells;
    var seed  = (o.seed | 0);

    var sS = seed ^ 0x5be1, sS2 = seed ^ 0x5be2;
    var sD = seed ^ 0xd17a, sD2 = seed ^ 0xd17b;
    var cS = synopticCal(cells, sS, sS2), cD = synopticCal(cells, sD, sD2);

    var nS = (synopticRaw(u, cells, sS, sS2) - cS.mean) / cS.dev;   //[-1, 1], mean 0
    var nD = (synopticRaw(u, cells, sD, sD2) - cD.mean) / cD.dev;

    //Clamped so 1±amp is a GUARANTEE rather than a measurement. See synopticCal.
    var amp = o.synopticAmp || 0;
    var mul = 1.0 + amp * (nS < -1 ? -1 : nS > 1 ? 1 : nS);
    if(mul < 0.15) mul = 0.15;
    var dd = nD < -1 ? -1 : nD > 1 ? 1 : nD;
    return { speedMul: mul, dirDeg: (o.synopticDirDeg || 0) * dd };
  }

  //--- ONE LAW: everything a plant is, derived from how tall it is -----------------------
  //
  //These take a height and nothing else, so they sit at module scope rather than on an
  //instance — the editor's Configure panel has to tell an author what ticking the box will do
  //to THIS asset, and it has no wind field to ask. create() re-exposes each on its api.

  //SIZE THE EDDIES SO THEY ARRIVE AT THE PLANT'S OWN FREQUENCY. That is the whole law, and it
  //is Taylor's hypothesis read backwards: the field is frozen and advected past, so an eddy of
  //size L travelling at U delivers a gust every L/U seconds. Set L/U = 1/fn and the wind drums
  //the plant at exactly its own tempo. Every plant is then driven at resonance BY CONSTRUCTION
  //rather than by a coincidence that has to be checked — which is what makes grass shimmer and
  //trees sway in the same wind. One law, resonance at every scale.
  //
  //    L = U / fn(h) = U * sqrt(h) / 1.7
  //
  //THE TWO PROPERTIES THIS BUYS, both measured, neither obtainable from a geometric scale:
  //
  //  · THE QUADRATURE CAN NEVER ALIAS. The stateless convolution samples the plant's past at
  //    span/taps seconds, which is span*U/taps metres, against a correlation length L. With
  //    L = U/fn and span ~ 3/fn that ratio is 3/taps — INDEPENDENT of height and of wind speed.
  //    0.20 eddies per tap at 16 taps, for every plant in every wind, always well resolved.
  //  · THE CHARACTER OF THE MOTION DOES NOT CHANGE WITH THE WEATHER. Measured on a 0.35 m blade
  //    at 2, 5.5 and 12 m/s, its tip motion splits 47/47/45% below 1 Hz and 22/22/24% in its own
  //    ring band — the same meadow, moving more. A fixed geometric scale is wildly speed
  //    dependent by comparison (92% slow and 4% ring at 2 m/s; 26% and 34% at 12 m/s), so the
  //    grass would heave in a light breeze and buzz in a strong one.
  //
  //⚠ HONEST CAVEAT: a real turbulence length scale does NOT depend on wind speed. It is
  //geometric — the surface-layer integral scale at grass height is tens of metres whatever the
  //wind is doing. This is therefore a STYLISATION, and the one place in this file where
  //appearance is chosen over the textbook. It is preferred because the alternative lies worse:
  //a fixed scale swings the motion's CHARACTER with the weather, which a viewer notices, while
  //an eddy size drifting slowly over a day is something nobody can see.
  //
  //WHAT CAME BEFORE, so it is not re-tried:
  //  · L = 60 m for everything (a canopy value). 99.7% of its power below 0.5 Hz, so grass sat
  //    dead. More octaves do NOT fix it: a Kolmogorov spectrum means the small scales carry
  //    almost no energy by construction, and 5 octaves to 8 moved the power above 1 Hz from
  //    0.2% to 0.4%.
  //  · L = h, the plant's own height. This put the field's peak at U/h — 15.6 Hz for a blade at
  //    5.5 m/s, five times above anything it can answer — and landed consecutive convolution
  //    taps 1.02 turbulence lengths apart, so the quadrature ALIASED instead of integrating:
  //    17% of the tip's motion energy sat above 8 Hz on a 2.9 Hz plant, which no oscillator can
  //    produce. That is what "twitchy" was, and more taps is not the cure — resolving a 0.35 m
  //    eddy over a 1.04 s span needs about 130 of them.
  //  · L = 8h. Fixed the aliasing, lost the resonance and gained the speed dependence above.
  function scaleForHeight(heightM, speedMs){
    var U = (speedMs != null && speedMs > 0) ? speedMs : SCALE_REF_SPEED_MS;
    var L = U / naturalHzForHeight(heightM);
    if(L < MIN_TURBULENCE_SCALE_M) L = MIN_TURBULENCE_SCALE_M;
    return L;
  }

  //AND THE SAME ARGUMENT DOES NOT STOP AT THE FORCING. A plant is a cantilever, and a
  //cantilever's natural frequency and its damping are set by its length too — so if the
  //FORCING is a function of height and the RESPONSE is a function of height, there is nothing
  //left for a per-asset number to say, and `plant(fn, zeta, taps, h)` follows from `h` alone.
  //
  //That is what makes the authoring surface a checkbox and one multiplier rather than three
  //sliders an author has no way to reason about. It is also what keeps a plant honest when
  //it is SCALED: a tuft dropped at 2.2x is a taller plant, and it should ring slower.
  //
  //Fitted against the four species the module was measured on (WIND.md's table). The fit is
  //what is stated; the numbers are illustrative and the TEST asserts the property (each
  //plant's forcing lands on its own natural frequency) rather than these constants — but it
  //now ALSO asserts that the laws reproduce the table, because they quietly stopped doing so
  //and nothing anywhere noticed for a month.
  //
  //    height    fn measured   fn (law)      zeta measured   zeta (law)
  //    0.3 m         3.0          2.97            0.35 *        0.200
  //    1.0           1.8          1.85            0.30 *        0.182
  //    4             0.9          0.88            0.22 *        0.160
  //    15            0.35         0.35            0.14          0.140
  //
  //    * the zeta column is deliberately NOT followed at the small end — see the damping note
  //      below, where 0.35 for grass is argued down to 0.20. The 15 m value is followed
  //      exactly, and the whole tall end hangs on it.
  //
  //⚠ THE EXPONENT STEEPENS WITH SIZE, SO A FIXED ONE CANNOT FIT THE TABLE. Read the measured
  //points as slopes between neighbours and they are -0.42 (0.3 -> 1 m), -0.50 (1 -> 4) and
  //-0.72 (4 -> 15). That is structure, not scatter: a tree is not a scaled-up grass blade. Its
  //crown mass sits high and its stem tapers, and both push the frequency down faster than
  //geometric similarity would. A single fixed exponent has to miss somewhere, and `1.7 h^-0.5`
  //missed at 15 m by +25% — it called a 0.35 Hz tree 0.44 Hz.
  //
  //⚠ AND THE OLD COMMENT HERE EXCUSED EXACTLY THAT RESIDUAL: "the 15 m residual is the largest
  //and it does not matter: a plant that tall is handed to createOscillator() anyway". Nothing
  //is handed to createOscillator() — it has no consumer and never has had one. Every tree in
  //every world runs through THIS law, so the one height the fit was allowed to miss is the one
  //height it is actually asked about. An excuse that depends on unbuilt code is not an excuse.
  //
  //    fn = FN_AT_1M * h^(FN_POWER + FN_POWER_PER_LN * ln h)
  //
  //Least squares in log-log on all four points; one more constant buys the whole table to 3%.
  //It also tames an end nobody had looked at: at the 0.02 m floor the old law claimed 12 Hz,
  //above anything that can respond to wind at all. This one says 4.8 Hz.
  //
  //⚠ A quadratic in log h CAN turn around, and one that did would make a big tree ring FASTER
  //than a small one. It is monotonically decreasing over 0.02-60 m and the test asserts it.
  var FN_AT_1M = 1.849, FN_POWER = -0.4607, FN_POWER_PER_LN = -0.05567;
  //⚠ DAMPING WAS 0.35 AT 0.3 m AND THAT IS TOO HIGH FOR A PLANT. The old table quoted zeta 0.35
  //alongside "15 ring crossings", and those two cannot both be true: zeta 0.35 decays to 9.6% of
  //amplitude per cycle, which is under 3 crossings. Published values for cereal stems — with
  //aerodynamic damping already included, which is the bulk of it — sit around 0.1 to 0.2.
  //
  //It matters visually as well as physically. Q = 1/(2 zeta), so 0.35 amplifies a plant's own
  //band by only 1.4x, and against a Kolmogorov forcing that leaves almost no ring at any honest
  //turbulence scale. At 0.20 the amplification is 2.5x and the snap-back survives the move to a
  //larger, better-sampled outer scale.
  //
  //⚠⚠ THE TALL END WAS COLLATERAL DAMAGE OF THAT FIX, AND THAT IS WHAT "THE TREES ARE IN AN
  //EARTHQUAKE" WAS. Lowering the intercept for grass is the argument above. Flattening the
  //SLOPE 0.055 -> 0.030 at the same time was never argued for, and the tall end had been
  //right: 0.135 against a measured 0.14. The flatter slope dropped a 15 m tree to 0.084 — Q
  //3.7 -> 5.9 — and a Q-6 oscillator driven at its own frequency by construction (see
  //scaleForHeight) does not sway, it rings. Measured on the shipped banded path at 5.5 m/s,
  //that alone put 13% of a 14 m tree's tip motion above 0.2 Hz and doubled its tip SPEED.
  //
  //So the slope is set by the two ends now rather than inherited from one of them:
  //zeta(0.3) = 0.20, the grass decision above, judged on screen; zeta(15) = 0.14, the measured
  //value, inside the published 0.1-0.3 for trees IN WIND where crown aerodynamic damping is
  //the bulk of it. (0.20 - 0.14) / ln(15/0.3) = 0.0153.
  //
  //⚠ Do not re-flatten this to make grass ring more. Grass is the INTERCEPT; the slope belongs
  //to the tall end. They are two decisions and they were conflated once already.
  var ZETA_AT_0M3 = 0.20, ZETA_PER_LN = 0.0153;

  function naturalHzForHeight(heightM){
  var h = heightM > 0.02 ? heightM : 0.02;
  return FN_AT_1M * Math.pow(h, FN_POWER + FN_POWER_PER_LN * Math.log(h));
  }

  function dampingForHeight(heightM){
  var h = heightM > 0.02 ? heightM : 0.02;
  var z = ZETA_AT_0M3 - ZETA_PER_LN * Math.log(h / 0.3);
  if(z < 0.08) z = 0.08; else if(z > 0.50) z = 0.50;
  return z;
  }

  //--- a hierarchy INSIDE one plant --------------------------------------------------------
  //The twins of windLeafScale() / windHierarchy() in glsl/wind/wind.glsl, where the shader-side
  //versions live and where the long note is. Kept here so the CPU consumers and the editor's
  //read-out agree with what the vertex shader will actually do, and so the constants have one
  //test asserting both files hold the same four numbers.
  var LEAF_FRAC = 0.02, LEAF_MIN = 0.15, LEAF_MAX = 0.50;
  var HIER_LO = 1.0, HIER_HI = 4.0;

  //The size of the thing that flutters at the end of a branch — nearly constant in absolute
  //terms rather than proportional to the tree, because a leaf cluster is a leaf cluster whether
  //it is on a sapling or an oak. Against the frequency law, 0.3 m rings at ~3 Hz: a twig.
  function leafScaleForHeight(heightM){
    var L = heightM * LEAF_FRAC;
    return L < LEAF_MIN ? LEAF_MIN : (L > LEAF_MAX ? LEAF_MAX : L);
  }

  //How much of the hierarchy applies. Zero below 1 m, so grass and low undergrowth bend as a
  //single cantilever exactly as before and pay nothing for a feature they do not want.
  function hierarchyForHeight(heightM){
    var t = (heightM - HIER_LO) / (HIER_HI - HIER_LO);
    if(t < 0) t = 0; else if(t > 1) t = 1;
    return t * t * (3.0 - 2.0 * t);              //smoothstep, matching GLSL's
  }

  //--- how far the tip actually moves ----------------------------------------------------
  //
  //Returned as a FRACTION OF THE PLANT'S HEIGHT, not in metres, and that is the decision the
  //authoring schema rests on. `windSway()`'s `stiffness` is metres of tip travel per (m/s)^2,
  //which spans three orders of magnitude between a grass blade and a trunk - an unusable
  //slider, and one that silently changes meaning when the asset is rescaled. A fraction is
  //scale-invariant: 30% of its height is 30% of its height whether the tuft was dropped at
  //1x or at 2.2x.
  //
  //Two reference points, both quoted at a 5 m/s breeze (drag 25): a grass blade leans about
  //12% of its height, a 15 m tree about 1% of its. The exponent is fitted through those two
  //AFTER the saturation below is undone - fitting the raw law to saturated targets is the
  //mistake that is easy to make here, because the saturator bites hardest exactly where the
  //grass reference sits, so a fit to the raw values comes out with the wrong exponent AND the
  //wrong constant.
  //
  //⚠ THE GRASS REFERENCE WAS 30% AND IT MADE THE FIELD LOOK STIFF. Not because 30% is a lot of
  //bend — it is — but because of WHERE ON THE SATURATOR it puts the resting state. At 30% the
  //raw value is 0.60, exactly half the saturation, and the local gain there is 1/(1+raw/sat)^2
  //= 0.25: a gust that DOUBLES the drag moves the tip from 30% to 40%. The grass sat permanently
  //laid over and barely responded to the wind changing, which reads as stiff however lively the
  //underlying field is. At 12% the local gain is 0.64, the same doubling gives 12% -> 20%, and
  //the plant spends most of its time upright with gusts visibly flattening it — which is what a
  //meadow does. Measured, this alone took the tip's sd from 12% of its mean to about 30%.
  //
  //Sanity check at the other end: grass is laid nearly flat (45%) at about 17 m/s, a strong
  //breeze bordering a near gale. That is the right speed for it.
  var TIP_AT_1M = 0.0665, TIP_HEIGHT_POWER = -0.688, DRAG_REF = 25.0;

  //AND IT SATURATES, which is a real term and not a clamp to stop the mesh turning inside
  //out. Flexible vegetation RECONFIGURES as it bends - leaves fold back, a crown streamlines,
  //the frontal area drops - so measured drag on real plants goes as U^(2+V) with the Vogel
  //exponent V between about -0.5 and -1.3, much nearer U^1 than U^2 once the plant is
  //leaning. The square law still governs the low-speed end, which is the end WIND.md's "do
  //not fight the drag law" note is about: a plant barely stirring in a light breeze is
  //correct, and the fix for that is `flex`, not linearising the drag.
  //
  //x/(1 + x/sat) rather than tanh: monotone, exact at the origin, asymptotic to `sat`, and
  //it exists in GLSL ES 1.00, which tanh does not.
  var TIP_SATURATION = 0.60;

  //`dragMag` is |wind|^2 in (m/s)^2 - the magnitude of the vector bendAt() returns, or
  //speed*speed for the stateless case. `flex` is the authored per-asset multiplier
  //(config.windFlex), 1.0 by default.
  function swayFrac(dragMag, heightM, flex){
    var h = heightM > 0.02 ? heightM : 0.02;
    var raw = (flex == null ? 1.0 : flex) * TIP_AT_1M * Math.pow(h, TIP_HEIGHT_POWER) *
              (dragMag / DRAG_REF);
    if(raw <= 0) return 0;
    return raw / (1.0 + raw / TIP_SATURATION);
  }

  //The same law expressed the way glsl/wind/wind.glsl's windSway() wants it, for a caller
  //that has to hand a `stiffness` to the existing signature. Metres of tip travel per
  //(m/s)^2, UNSATURATED - so it only agrees with swayFrac() in a light breeze, which is
  //exactly what "stiffness" means.
  function stiffnessForHeight(heightM, flex){
    var h = heightM > 0.02 ? heightM : 0.02;
    return (flex == null ? 1.0 : flex) * TIP_AT_1M * Math.pow(h, TIP_HEIGHT_POWER) * h / DRAG_REF;
  }

  //--- the module ----------------------------------------------------------------------

  function create(options){
    var o = {};
    for(var k in DEFAULTS) if(DEFAULTS.hasOwnProperty(k)) o[k] = DEFAULTS[k];
    if(options) for(var j in options) if(options.hasOwnProperty(j) && options[j] != null) o[j] = options[j];

    var sampleHeight = o.sampleHeight || null;
    var externalState = o.state || null;
    var phases = new Float64Array(MAX_OCTAVES * 2);
    var gustPhases = new Float64Array(MAX_OCTAVES * 2);

    //Neutral-surface-layer turbulence intensity, sigma_u / U = 1 / ln(z / z0). Over short
    //grass at 10 m that is 0.17; under a forest canopy edge it is nearer 0.4. This is the
    //number that decides how gusty the world feels, and it comes from the roughness rather
    //than from a slider.
    var neutralIntensity = 0;
    function recomputeIntensity(){
      var zOverZ0 = o.referenceHeightM / o.roughnessM;
      if(zOverZ0 < 2.0) zOverZ0 = 2.0;
      neutralIntensity = 1.0 / Math.log(zOverZ0);
    }
    recomputeIntensity();

    //Peak factor for a short gust against a ten-minute mean. 3.0 is the standard value and
    //it is what turns an intensity into the gust factor a person would quote.
    var PEAK_FACTOR = 3.0;

    var api = {};

    api.options = o;
    api.neutralIntensity = neutralIntensity;

    //CHANGE THE WEATHER WHILE THE WORLD IS RUNNING.
    //
    //`options` is the live object and `state()` reads it every call, so mutating it directly
    //appears to work — and that is exactly the trap. ⚠ THE DISPLACEMENT TABLE IS BUILT ONCE
    //AND CACHED. Set `daySpeedMs` to 22 by hand and every plant leans as if it were blowing a
    //gale while the field still sweeps past at the old 5.5 m/s: the leaves and the motion
    //disagree, nothing errors, and only the picture is wrong. It is the same failure shape as
    //the frozen clock, and it is why this is a function rather than a documented assignment.
    //
    //Invalidating rather than rebuilding: the table costs 1440 `state()` calls and a change
    //usually arrives in a burst (an author dragging a slider writes one per frame), so it is
    //rebuilt lazily on the next `displacement()` — once, however many times it was set.
    //
    //Returns the options object, so a caller can read back what it actually holds.
    api.setOptions = function(patch){
      if(patch) for(var k in patch) if(patch[k] !== undefined) o[k] = patch[k];
      recomputeIntensity();
      api.neutralIntensity = neutralIntensity;
      dispX = dispZ = null;
      dispDayX = dispDayZ = 0;
      return o;
    };

    //--- how far the field has been carried -----------------------------------------------
    //A prefix-sum of the mean wind over one day, so displacement is a PURE FUNCTION of time:
    //deterministic across clients, independent of frame rate, and identical whether the world
    //has been running for an hour or was just scrubbed to noon in the editor. All three
    //matter - a stateful accumulator would give two players different weather and would make
    //the editor's timeline scrub jump the field.
    //
    //Periodic over ONE PERIOD, so the whole period is one constant and any later time is
    //`periods * periodTotal + a lookup`.
    //
    //⚠⚠ THE PERIOD IS NOT ALWAYS A DAY, AND ASSUMING IT WAS WOULD HAVE BEEN SILENT. This table
    //used to span exactly one day, on the stated assumption that the mean wind repeats daily -
    //which the diurnal curve does exactly. The synoptic layer breaks that assumption: day three
    //is windier than day one and blows from further south. A one-day table would then have
    //advected EVERY day at day one's weather, forever, while `state()` correctly reported the
    //new wind to every plant. Leaves leaning one way, the field sweeping another, nothing
    //erroring - the same failure shape as the cached displacement table in setOptions and as the
    //frozen clock before it. This repo has now met it three times.
    //
    //So the table spans `synopticPeriodDays`, which is why that option exists and why the
    //synoptic noise had to be exactly periodic. With the synoptic layer off, PERIOD_DAYS is 1
    //and every line below reduces to precisely what it was.
    //
    //A driven state that does not repeat over the period should supply its own
    //`displacementX`/`displacementZ` on the state object, and this table is then unused - which
    //is the route `the-cloud-factory` will take, since a real simulation repeats never.
    //One sample per minute of world time, kept from before the period was widened. MEASURED
    //rather than assumed, because the table now costs `synopticPeriodDays` times as much:
    //
    //   1440/day  15.4 ms  270 KB  worst advection error 0.0121 m/s   <- this
    //    720/day   9.3 ms  135 KB                        0.0241
    //    360/day   5.3 ms   67 KB                        0.0478       <- at the test tolerance
    //
    //The error is FIRST order in dt, not second, because mixingFraction has a kink where it
    //clamps at dawn and dusk. Halving the density to save 7 ms of one-time build would put the
    //error at the 0.05 m/s the tests allow, so it stays. 15 ms lands once, during world load,
    //while tiles are streaming; 270 KB is nothing on the hardware this targets.
    //
    //⚠ BOTH SCALE LINEARLY WITH `synopticPeriodDays`. A 60-day period is 75 ms and 1.3 MB.
    var DISP_PER_DAY = 1440;                    //one per minute of world time
    var dispX = null, dispZ = null, dispDayX = 0, dispDayZ = 0;
    var dispSamples = DISP_PER_DAY, dispPeriodS = 0;

    function buildDisplacementTable(){
      var periodDays = synopticOn(o) ? o.synopticPeriodDays : 1;
      dispSamples = Math.round(DISP_PER_DAY * periodDays);
      dispPeriodS = o.dayLengthS * periodDays;
      dispX = new Float64Array(dispSamples + 1);
      dispZ = new Float64Array(dispSamples + 1);
      var dt = dispPeriodS / dispSamples;
      for(var i = 0; i < dispSamples; i++){
        //Midpoint rule: second-order for the cost of the same number of samples.
        var st = api.state((i + 0.5) * dt);
        var rad = st.dirDeg * DEG;
        dispX[i + 1] = dispX[i] + (-Math.sin(rad) * st.speedMs) * dt;
        dispZ[i + 1] = dispZ[i] + (-Math.cos(rad) * st.speedMs) * dt;
      }
      dispDayX = dispX[dispSamples];
      dispDayZ = dispZ[dispSamples];
    }

    api.displacement = function(timeSeconds){
      var st = externalState ? api.state(timeSeconds) : null;
      if(st && st.displacementX != null) return { x: st.displacementX, z: st.displacementZ };
      if(!dispX) buildDisplacementTable();
      var days = Math.floor(timeSeconds / dispPeriodS);          //PERIODS, not days
      var rem = timeSeconds - days * dispPeriodS;
      var u = rem / dispPeriodS * dispSamples;
      var i = Math.floor(u); if(i < 0) i = 0; else if(i > dispSamples - 1) i = dispSamples - 1;
      var f = u - i;
      //DIVIDED BY THE TIME SCALE, which is what keeps a fast calendar from becoming a fast wind.
      //The table integrates the mean wind over WORLD seconds; dividing turns it into the same
      //integral over REAL seconds, so the field always advects at U metres per real second
      //however quickly the day is running. See DEFAULTS.timeScale.
      var ts = o.timeScale > 0 ? o.timeScale : 1;
      return {
        x: (days * dispDayX + dispX[i] + (dispX[i + 1] - dispX[i]) * f) / ts,
        z: (days * dispDayZ + dispZ[i] + (dispZ[i + 1] - dispZ[i]) * f) / ts
      };
    };

    //The two-or-three scalars that a weather model would supply instead. THIS is the seam.
    api.state = function(timeSeconds){
      if(externalState) return externalState(timeSeconds);

      var hour = (timeSeconds / o.dayLengthS) * 24.0;
      hour = hour - Math.floor(hour / 24.0) * 24.0;
      var mix = mixingFraction(hour);

      //THE WEATHER SYSTEM OVERHEAD, which is what stops every day being the same day. It scales
      //the whole diurnal curve rather than being added to it: a still system means a calm night
      //AND a calm afternoon, which is how a settled spell actually reads. Gustiness follows for
      //free, because turbulenceIntensity is a RATIO and the gust it produces is a fraction of
      //the mean - a blustery system is absolutely gustier without a third noise channel.
      var syn = synopticAt(timeSeconds, o);

      var speed = (o.calmSpeedMs + (o.daySpeedMs - o.calmSpeedMs) * mix) * syn.speedMul;

      //Direction wanders with the same cycle, a quarter-period out of phase so the shift
      //happens through the morning rather than at the windiest moment. The synoptic offset is
      //added on top: the within-day backing and veering rides a bearing that is itself slowly
      //swinging as systems pass.
      var wander = Math.sin(2.0 * Math.PI * (hour - 9.0) / 24.0) * o.dirWanderDeg * 0.5;

      //Stable air at night suppresses turbulence but never removes it: there is always
      //mechanical shear near the ground. Daytime convection adds to it.
      var intensity = neutralIntensity * (0.45 + 0.55 * mix);

      return {
        dirDeg: normaliseBearing(o.dirDeg + wander + syn.dirDeg),
        speedMs: speed,
        turbulenceIntensity: intensity,
        gustFactor: 1.0 + PEAK_FACTOR * intensity,
        turbulenceScaleM: o.turbulenceScaleM,
        hourOfDay: hour,
        //What the system overhead is doing, for anything that wants to SAY so - a debug
        //read-out, or an editor showing an author why today is calmer than yesterday.
        synopticSpeedMul: syn.speedMul,
        synopticDirDeg: syn.dirDeg
      };
    };

    //Phases for the shader. Call once per frame, upload as a uniform array, and the GLSL
    //twin will agree with windAt() below forever.
    api.phases = function(timeSeconds, st, scaleOverride){
      st = st || api.state(timeSeconds);
      var disp = api.displacement(timeSeconds);
      advectionPhasesFromOffset(disp.x, disp.z, scaleOverride || st.turbulenceScaleM,
                                o.octaves, phases);
      return phases;
    };

    //Phases for the GUST band. One scale for the whole world, so one array serves every plant
    //and every consumer — unlike api.phases(), which is per turbulence scale and therefore per
    //band. Upload as uWindGustPhase[].
    api.gustPhases = function(timeSeconds){
      var disp = api.displacement(timeSeconds);
      return advectionPhasesFromOffset(disp.x, disp.z, o.gustScaleM, o.octaves, gustPhases);
    };

    //The gust band's contribution, as a MULTIPLIER on the local mean wind. Multiplicative
    //because that is what a gust is — it raises the wind here for a while, and the small-scale
    //turbulence rides on the raised value rather than being added to it.
    //
    //Clamped above zero: a deep enough lull must not turn the wind around, and a negative mean
    //would flip every plant in the hollow.
    api.gustMulAt = function(x, z, timeSeconds, st){
      var gi = (st || api.state(timeSeconds)).turbulenceIntensity * o.gustIntensityRatio;
      if(!(gi > 0)) return 1.0;
      var gp = api.gustPhases(timeSeconds);
      var g = (advectedFbmPhased(x, z, o.gustScaleM, o.octaves, o.seed + 4241, gp) - 0.5) *
              2.0 * fbmUnitScale(o.octaves);
      var m = 1.0 + gi * g;
      return m < 0.05 ? 0.05 : m;
    };

    //--- terrain ------------------------------------------------------------------------
    //Three effects, all of them from the injected sampleHeight and none of them from
    //a-faraway-land's terrain classes. Each is a standard result rather than a knob.
    //
    //SPEED-UP over a rise. Jackson-Hunt: air crossing a low hill is squeezed against the
    //stable air above it and accelerates, and the fractional speed-up at the crest goes as
    //about twice the upwind slope. This is why ridgelines are where turbines and windbreaks
    //go, and it is the single most legible terrain effect in a landscape.
    //
    //SHELTER in the lee. Downwind of a rise the flow separates and the surface wind drops,
    //recovering over roughly ten to twenty times the height of the obstacle. This is the one
    //that makes walking round a hill feel like something.
    //
    //CHANNELLING along a valley. Confined flow turns to follow the valley axis rather than
    //climbing out of it, so a valley can have a wind quite different from the free stream.
    //Implemented by turning toward the local contour direction, weighted by how sunken the
    //point is — the contour is perpendicular to the height gradient, which is what a valley
    //floor's axis is.
    //
    //Returns a multiplier on speed and an absolute bearing, both already combined. Static for
    //a given point and free-stream direction, so a caller placing ten thousand grass tufts
    //should evaluate it once each at placement and keep the result.
    api.shelterAt = function(x, z, dirDeg){
      if(!sampleHeight) return { speedScale: 1.0, dirDeg: dirDeg, exposure: 0.0 };

      var R = o.terrainRadiusM;
      var rad = dirDeg * DEG;
      //Unit vector pointing UPWIND (toward where the air is coming from).
      var ux = Math.sin(rad), uz = Math.cos(rad);

      var h0 = sampleHeight(x, z);

      //Topographic position: this point against the mean of a ring around it. Positive on a
      //ridge or a summit, negative in a hollow or a valley floor.
      var ring = 0.0, N = 8;
      for(var i = 0; i < N; i++){
        var a = (i / N) * 2.0 * Math.PI;
        ring += sampleHeight(x + Math.cos(a) * R, z + Math.sin(a) * R);
      }
      ring /= N;
      var tpi = h0 - ring;

      //SPEED-UP is driven by how far the point stands ABOVE its surroundings, not by the local
      //gradient - and that distinction is the whole of it. The gradient at the crest of a hill
      //is ZERO, because a crest is a maximum, so a slope-driven speed-up gives exactly no
      //acceleration at the one place the wind is fastest. `tpi / R` is the effective H/L that
      //Jackson-Hunt's speed-up is proportional to, which is the quantity that actually applies.
      //The upwind slope is kept as a smaller second term, because the upper windward face
      //accelerates too, just less than the crest does.
      var hE = sampleHeight(x + R * 0.25, z), hW = sampleHeight(x - R * 0.25, z);
      var hN = sampleHeight(x, z + R * 0.25), hS = sampleHeight(x, z - R * 0.25);
      var gx = (hE - hW) / (R * 0.5);
      var gz = (hN - hS) / (R * 0.5);
      var rad = dirDeg * DEG;
      //Unit vector pointing UPWIND (toward where the air is coming from).
      var ux = Math.sin(rad), uz = Math.cos(rad);
      var upwindSlope = -(gx * ux + gz * uz);

      var effectiveSlope = tpi / R + 0.5 * upwindSlope;
      var speedUp = 1.0 + o.speedUpPerSlope * effectiveSlope;
      if(speedUp < 0.4) speedUp = 0.4;
      if(speedUp > o.maxSpeedUp) speedUp = o.maxSpeedUp;

      //Lee shelter. Look upwind at several distances for ground that stands above this point,
      //weight each by how far away it is, and take the worst. A barrier one obstacle-height
      //upwind shelters hard; the same barrier twenty heights upwind barely registers.
      var barrier = 0.0;
      for(var d = 1; d <= 4; d++){
        var dist = R * d * 0.5;
        var hu = sampleHeight(x + ux * dist, z + uz * dist);
        var rise = hu - h0;
        if(rise <= 0) continue;
        //Recovery over ~15 obstacle heights.
        var reach = 15.0 * rise;
        var w = reach > 0 ? 1.0 - dist / reach : 0.0;
        if(w < 0) w = 0;
        var b = w * rise / (rise + R * 0.10);
        if(b > barrier) barrier = b;
      }
      var shelter = 1.0 - barrier;
      if(shelter < o.minShelter) shelter = o.minShelter;

      //CHANNELLING along the valley AXIS, found by looking for the direction in which the
      //ground rises least. The obvious implementation takes the contour, perpendicular to the
      //height gradient - and it fails exactly where it is needed, because on the floor of a
      //symmetric valley the gradient is zero and the contour is undefined. Sampling a set of
      //directions is robust there and costs eight height reads.
      //
      //Axes are undirected, so half a turn covers them all; the wind then picks whichever end
      //it was already heading toward.
      var outDir = dirDeg;
      var K = 6, bestRise = 1e30, bestAx = 0, bestAz = 0, worstRise = -1e30;
      for(var k = 0; k < K; k++){
        var th = (k / K) * Math.PI;
        var axx = Math.cos(th), azz = Math.sin(th);
        var rise2 = 0.5 * (sampleHeight(x + axx * R, z + azz * R) +
                           sampleHeight(x - axx * R, z - azz * R)) - h0;
        if(rise2 < bestRise){ bestRise = rise2; bestAx = axx; bestAz = azz; }
        if(rise2 > worstRise) worstRise = rise2;
      }
      //Confined when the ground rises much more across the axis than along it. Dimensionless,
      //and zero on open ground where every direction is alike.
      var spread = worstRise - bestRise;
      var confinement = spread / (spread + R * 0.25);
      if(tpi > 0) confinement *= 0.0;          //a ridge crest channels nothing
      if(confinement > 1.0) confinement = 1.0;
      if(confinement > 0.02){
        //The free stream blows TOWARD -u.
        var fx = -ux, fz = -uz;
        var cxv = bestAx, czv = bestAz;
        if(cxv * fx + czv * fz < 0){ cxv = -cxv; czv = -czv; }
        var bx = fx + (cxv - fx) * confinement * o.channelStrength;
        var bz = fz + (czv - fz) * confinement * o.channelStrength;
        //Back to a meteorological bearing (the direction it comes FROM). atan2 returns
        //[-180, 180] and a bearing is [0, 360): a consumer comparing this against a preset
        //wind direction, or lerping between two of them, needs the same range at both ends.
        outDir = normaliseBearing(Math.atan2(-bx, -bz) / DEG);
      }

      return {
        speedScale: speedUp * shelter,
        dirDeg: outDir,
        exposure: tpi
      };
    };

    //--- the field ----------------------------------------------------------------------
    //The CPU twin of glsl/wind/wind.glsl. Returns a wind VECTOR in world axes: x east,
    //z south, metres per second, blowing toward the vector.
    //
    //Two independent noise fields, not one. The along-wind component modulates the speed
    //(this is the gust arriving) and the cross-wind component swings the direction (this is
    //the gust not arriving straight on). A single field gives grass that pulses without ever
    //changing which way it leans, which reads as a pump rather than as weather.
    //`gustMul` lets a caller supply the gust band's multiplier instead of having it evaluated
    //here. That is not an optimisation, it is what keeps the CPU and the GPU computing the SAME
    //field: the gust is quasi-static to any plant that reads it, so the shader evaluates it ONCE
    //per texel and reuses it across all 16 convolution taps. If bendAt() below let each tap
    //sample its own gust, the two would drift apart by a few percent — measured at 0.964 of the
    //shader's answer before this argument existed, which is small, silent, and exactly the class
    //of divergence this whole module is built to prevent.
    api.windAt = function(x, z, timeSeconds, shelter, scaleOverride, gustMul){
      var st = api.state(timeSeconds);
      scaleOverride = scaleOverride || 0;
      var ph = api.phases(timeSeconds, st, scaleOverride);

      var dir = st.dirDeg, scale = 1.0;
      if(shelter){ dir = shelter.dirDeg; scale = shelter.speedScale; }
      else if(sampleHeight){
        var s = api.shelterAt(x, z, st.dirDeg);
        dir = s.dirDeg; scale = s.speedScale;
      }

      //The eddies that matter are the ones the size of the thing being moved - see
      //scaleForHeight(). A caller that knows the height passes the scale; the default is the
      //canopy-scale outer value.
      var scaleM = scaleOverride > 0 ? scaleOverride : st.turbulenceScaleM;
      var along = advectedFbmPhased(x, z, scaleM, o.octaves, o.seed, ph);
      var cross = advectedFbmPhased(x + 8191.0, z - 5077.0, scaleM, o.octaves,
                                    o.seed + 7919, ph);
      //Centre AND normalise to unit variance. "Well under a half" was the old comment and it
      //was the bug: at five octaves the centred sd is 0.252, so every gust arrived at a quarter
      //strength and turbulenceIntensity meant nothing in particular. See fbmUnitScale().
      var unit = fbmUnitScale(o.octaves);
      along = (along - 0.5) * 2.0 * unit;
      cross = (cross - 0.5) * 2.0 * unit;

      //The gust band raises (or drops) the local mean before the resonant turbulence is applied
      //to it. The shader does the same thing at its own call site — see windGustMul() in
      //glsl/wind/wind.glsl — rather than inside its windAt(), because there the multiplier is
      //computed ONCE per texel and reused across all 16 convolution taps.
      var mean = st.speedMs * scale *
                 (gustMul != null ? gustMul : api.gustMulAt(x, z, timeSeconds, st));
      //⚠ THE PEAK FACTOR DOES NOT BELONG HERE, and having it here was the other half of the
      //too-calm bug. Turbulence intensity IS sigma_u / U — the standard deviation, already. The
      //peak factor is the ratio a gust of a few seconds bears to a ten-minute mean, and its job
      //is to turn that sd into the GUST FACTOR a forecast would quote; multiplying the field by
      //it would claim a 51% intensity while the unnormalised fbm quietly divided it back down
      //by four. Two errors that nearly cancelled, which is why neither was visible. With `along`
      //now unit variance, the fluctuation is exactly the intensity, and the tails supply the
      //peaks on their own.
      var speed = mean * (1.0 + st.turbulenceIntensity * along);
      if(speed < 0) speed = 0;
      //Cross-wind swing, in radians. The same intensity, converted to an angle by the small
      //angle relation sigma_v / U.
      var swing = st.turbulenceIntensity * cross;

      var rad = dir * DEG + swing;
      return { x: -Math.sin(rad) * speed, z: -Math.cos(rad) * speed, speed: speed };
    };

    //--- how a PLANT responds, as opposed to what the wind does ---------------------------
    //
    //A plant is not a weather vane. It is a damped oscillator with mass, so it lags a gust,
    //overshoots it, and rings before it settles. Measured from the step response of the
    //parameters below, against a direct follow's flat 1.00 with no overshoot at all:
    //
    //    grass blade   3.0 Hz  z 0.35   peak 1.30   30% over   settles 0.40 s   15 crossings
    //    tall grass    1.8     0.30     1.37        37%        0.87 s           17
    //    sapling       0.9     0.22     1.49        49%        2.36 s           11
    //    15 m tree     0.35    0.14     1.64        64%        9.00 s            4
    //
    //Thirty percent is not a subtlety, it is the snap-back you see cross a meadow. Grass needs
    //this as much as a tree does; what differs is how LONG it rings, and that turns out to
    //decide the whole implementation.
    //
    //THE TRICK, AND IT IS THE WHOLE REASON THIS CAN BE STATELESS. The response of a linear
    //oscillator is the forcing convolved with its impulse response - it is an integral over
    //the plant's PAST. And under Taylor's frozen turbulence the past is not stored anywhere,
    //it is DOWNWIND: the air that was here a moment ago has since moved on, so "the wind here
    //tau seconds ago" is exactly "the field at here + toward*U*tau, now". The oscillator's
    //memory becomes a few samples in space, and needs no per-instance state at all.
    //
    //    x(t) = w^2 * integral f(t - tau) h(tau) dtau,   h(tau) = e^(-z w tau) sin(wd tau)/wd
    //
    //so the taps are that impulse response sampled, and the offsets are `speed * lag`.
    //
    //WHICH IS ALSO WHY BIG TREES ARE DIFFERENT, and it falls out of the numbers rather than
    //being decided. The convolution has to span the settling time, so at 5 m/s:
    //
    //    grass       0.40 s  ->   2 m of upwind samples   - inside one lattice cell, cheap
    //    tall grass  0.87 s  ->   4 m                     - still cheap
    //    15 m tree   9.00 s  ->  45 m                     - the whole turbulence scale, aliases
    //
    //So short-ringing plants get their dynamics free and stateless; long-ringing ones want the
    //real thing, which is `createOscillator` below - and there are only ever tens of those in
    //front of the camera, so the state is affordable exactly where it is needed.
    //
    //`taps` trades cost against fidelity. Nyquist on the ring needs dt < 1/(2 fd), which is
    //about 0.18 s for grass, over a 0.6 s span - so four taps is the floor and eight is
    //comfortable. tests/test-wind/wind.test.js measures the curve rather than asserting one.
    api.scaleForHeight = scaleForHeight;

    api.plant = function(naturalHz, dampingRatio, taps, heightM){
      var fn = naturalHz > 0.01 ? naturalHz : 0.01;
      var z = dampingRatio; if(z < 0.02) z = 0.02; else if(z > 0.99) z = 0.99;
      var K = taps || 6;
      var wn = 2.0 * Math.PI * fn, wd = wn * Math.sqrt(1.0 - z * z);
      //Span four time constants of the envelope, or three ring periods, whichever is longer -
      //stopping early truncates the tail and shows up as a response that never quite settles.
      var span = Math.max(4.0 / (z * wn), 3.0 / fn);
      var dtau = span / K;
      var lags = new Float64Array(K), weights = new Float64Array(K), sum = 0;
      for(var k = 0; k < K; k++){
        var tau = (k + 0.5) * dtau;
        var h = Math.exp(-z * wn * tau) * Math.sin(wd * tau) / wd;
        lags[k] = tau; weights[k] = h * dtau; sum += h * dtau;
      }
      //Normalise to unit DC gain, so a steady wind gives the same bend a direct follow would
      //and only the TRANSIENT differs. Without this, changing the damping would silently
      //change how hard the plant leans in a constant breeze.
      if(sum > 1e-12) for(var j = 0; j < K; j++) weights[j] /= sum;
      var h = heightM > 0 ? heightM : 1.0;
      //At the REFERENCE speed. plantForHeight() overwrites it with the live one, and
      //WindBendField refreshes it every frame — the lags and weights below do not depend on
      //speed, so only this one number moves.
      return { naturalHz: fn, dampingRatio: z, taps: K, lags: lags, weights: weights,
               span: span, heightM: h, turbulenceScaleM: scaleForHeight(h) };
    };

    api.naturalHzForHeight  = naturalHzForHeight;
    api.leafScaleForHeight  = leafScaleForHeight;
    api.hierarchyForHeight  = hierarchyForHeight;
    api.dampingForHeight    = dampingForHeight;
    api.swayFrac            = swayFrac;
    api.stiffnessForHeight  = stiffnessForHeight;

    //A species descriptor for a plant of this world height, and the only entry point a
    //consumer should need. `taps` still trades cost against fidelity; the height decides
    //everything else, including the turbulence scale via plant().
    //
    //⚠ THE RESONANCE DIAGONAL HOLDS UP TO ABOUT 4 m AND THEN STOPS, which is measured rather
    //than assumed (tests/test-wind/wind.test.js, section 6). Advection puts a field of scale L
    //at f = U/L, while a cantilever's frequency goes as h^-1/2, so the two cross somewhere
    //between 4 m and 15 m:
    //
    //    height      0.3      1       4       15
    //    plant fn    3.10    1.70    0.85    0.44   Hz
    //    U/L @5m/s  16.7     5.0     1.25    0.33   Hz
    //
    //Below the crossing a plant sits on its field's high-frequency tail; above it, on the low
    //side, where most of a big field's energy has gone to frequencies far below anything a tree
    //responds to. Measured, a 15 m plant is actually better driven by a 4 m field (27.9% of that
    //field's energy at 0.44 Hz) than by its own 15 m one (19.4%).
    //
    //That is NOT a constant to retune. It is the same fact that sends tall plants to
    //createOscillator() below: a 15 m tree rings for 9 s, which is 45 m of upwind samples,
    //comparable to the whole turbulence scale — the stateless path was never meant for it. Both
    //own-scale figures still beat the single 60 m canopy value at every height, which is the
    //finding that mattered; the diagonal is the stronger claim and it has a ceiling.
    //`speedMs` sizes the eddies so they arrive at this plant's own frequency — see
    //scaleForHeight(). Omit it and the reference speed is used, which is right for anything
    //that only wants the plant's dynamics; a consumer driving a live field should pass
    //`state(t).speedMs`, or keep `turbulenceScaleM` up to date itself (WindBendField does the
    //latter, because the lags and weights do not depend on speed and rebuilding them per frame
    //would allocate for nothing).
    api.plantForHeight = function(heightM, taps, speedMs){
      var h = heightM > 0 ? heightM : 1.0;
      var p = api.plant(api.naturalHzForHeight(h), api.dampingForHeight(h), taps || 16, h);
      p.turbulenceScaleM = scaleForHeight(h, speedMs);
      return p;
    };

    //The stateless response. Returns the DRAG vector the plant feels, already convolved with
    //its own dynamics - so it overshoots and rings without storing anything.
    //
    //Drag goes as the SQUARE of the wind speed, which is why a plant barely stirs in a light
    //breeze and lies flat in a strong one, and it is squared HERE rather than in the shader's
    //sway so that the convolution acts on the actual forcing.
    api.bendAt = function(x, z, timeSeconds, plant, shelter){
      var st = api.state(timeSeconds);
      var dir = shelter ? shelter.dirDeg : st.dirDeg;
      var scale = shelter ? shelter.speedScale : 1.0;
      //The offset to each tap is the EXACT displacement over that lag, not speed * lag.
      //That looks like a refinement and is not: the tolerance scales with the turbulence
      //length, and a grass blade's is 0.3 m, so a few centimetres of error is a large part of
      //a lattice cell and the sample comes back off a different eddy entirely. Measured, the
      //approximation caps the reproduction of a 3 Hz ring at 0.55 however many taps are used,
      //while the exact form converges. A 15 m tree never noticed, because at a 15 m scale the
      //same error is nothing - which is exactly why it was easy to miss.
      //
      //The offsets are identical for every instance, so a caller driving a shader computes
      //these once per frame and uploads them; only the sampling position varies per plant.
      var here = api.displacement(timeSeconds);
      //ONCE, at the plant's own position, and then handed to every tap — see windAt's note.
      //The taps span a few metres of upwind field and the gust band is tens of metres across,
      //so resolving it per tap would cost sixteen evaluations to move the answer by nothing;
      //and it is what the shader does, which matters more than either.
      var gm = api.gustMulAt(x, z, timeSeconds, st);
      var ax = 0.0, az = 0.0;
      //⚠ THE LAG IS IN REAL SECONDS, THE CLOCK IS IN WORLD SECONDS. A plant's 0.3 s ring is
      //0.3 seconds of actual time; at an 8x calendar that is 2.4 of the clock this is given.
      var tsB = o.timeScale > 0 ? o.timeScale : 1;
      for(var k = 0; k < plant.taps; k++){
        var then = api.displacement(timeSeconds - plant.lags[k] * tsB);
        var ox = here.x - then.x, oz = here.z - then.z;
        var w = api.windAt(x + ox, z + oz, timeSeconds, shelter, plant.turbulenceScaleM, gm);
        var sp = w.speed;
        var drag = sp * sp;
        //Keep the direction of that sample, not the mean - a gust arriving off-axis pushes
        //off-axis, and that cross-wind component is half of what makes a field look alive.
        var inv = sp > 1e-6 ? drag / sp : 0.0;
        ax += plant.weights[k] * w.x * inv;
        az += plant.weights[k] * w.z * inv;
      }
      return { x: ax, z: az, magnitude: Math.sqrt(ax * ax + az * az) };
    };

    //--- and for the few things too heavy to do statelessly --------------------------------
    //
    //A driven damped oscillator, integrated ANALYTICALLY: the exact solution over the step,
    //not a discretisation of it. That matters for one specific reason. peaceful-island's
    //liam-physics is Verlet and its own header records the cost - "Verlet assumes a CONSTANT
    //dt ... a long frame can make a stiff chain diverge outright" - handled there with a fixed
    //substep and a 50 ms dt clamp. A single oscillator is simple enough to solve exactly, so
    //it is unconditionally stable at any dt, frame-rate independent, and cannot diverge. There
    //is no substep to tune and no clamp to forget.
    //
    //The transcendentals depend only on (wn, z, dt) and NOT on the instance, so a caller
    //stepping many trees should call `coefficients(dt)` once and hand it to every `step` -
    //which is what makes ten thousand of these cost 0.07 ms rather than ten times that.
    api.createOscillator = function(naturalHz, dampingRatio){
      var fn = naturalHz > 0.01 ? naturalHz : 0.01;
      var z = dampingRatio; if(z < 0.02) z = 0.02; else if(z > 0.99) z = 0.99;
      var wn = 2.0 * Math.PI * fn, wd = wn * Math.sqrt(1.0 - z * z), zwn = z * wn;
      var invW2 = 1.0 / (wn * wn);
      var osc = { x: 0, z: 0, vx: 0, vz: 0, naturalHz: fn, dampingRatio: z };

      osc.coefficients = function(dt){
        var e = Math.exp(-zwn * dt);
        return { e: e, c: Math.cos(wd * dt), s: Math.sin(wd * dt), wd: wd, zwn: zwn, inv: invW2 };
      };

      //`ax`, `az` are the driving acceleration - use bendAt's drag with plant.taps = 1, or any
      //force over mass. Returns the oscillator for chaining.
      osc.step = function(ax, az, k){
        var d = osc.x - ax * k.inv, v = osc.vx, t = (v + k.zwn * d) / k.wd;
        osc.x  = ax * k.inv + k.e * (d * k.c + t * k.s);
        osc.vx = k.e * (v * k.c - (k.wd * d + k.zwn * t) * k.s);
        d = osc.z - az * k.inv; v = osc.vz; t = (v + k.zwn * d) / k.wd;
        osc.z  = az * k.inv + k.e * (d * k.c + t * k.s);
        osc.vz = k.e * (v * k.c - (k.wd * d + k.zwn * t) * k.s);
        return osc;
      };
      return osc;
    };

    //The per-frame tap offsets, in metres. Identical for every instance of a species, so this
    //is computed once and uploaded; only the sampling POSITION varies per plant. This is what
    //makes the shader twin affordable at all.
    api.tapOffsets = function(timeSeconds, plant, out){
      out = out || new Float64Array(plant.taps * 2);
      var here = api.displacement(timeSeconds);
      //Lags are REAL seconds; the clock is world seconds. See bendAt.
      var tsT = o.timeScale > 0 ? o.timeScale : 1;
      for(var k = 0; k < plant.taps; k++){
        var then = api.displacement(timeSeconds - plant.lags[k] * tsT);
        out[k * 2] = here.x - then.x;
        out[k * 2 + 1] = here.z - then.z;
      }
      return out;
    };

    //Convenience for a consumer that only wants a scalar sway amount, e.g. an LOD that has
    //stopped animating individual blades.
    api.gustAt = function(x, z, timeSeconds){
      var w = api.windAt(x, z, timeSeconds);
      return w.speed;
    };

    return api;
  }

  ALand.core.WindField = {
    DEFAULTS: DEFAULTS,
    create: create,
    //Exposed for the parity test and for anything that wants the raw field.
    hash2i: hash2i,
    value2d: value2d,
    fade: fade,
    wrapPhase: wrapPhase,
    advectionPhases: advectionPhases,
    advectionPhasesFromOffset: advectionPhasesFromOffset,
    advectedFbmPhased: advectedFbmPhased,
    mixingFraction: mixingFraction,
    synopticAt: synopticAt,
    synopticCells: synopticCells,
    value1dPeriodic: value1dPeriodic,
    normaliseBearing: normaliseBearing,
    fbmUnitScale: fbmUnitScale,
    FBM_SD1: FBM_SD1,
    SCALE_REF_SPEED_MS: SCALE_REF_SPEED_MS,
    //The height laws, for anything that wants them without building a field — the editor's
    //Configure panel is the caller that matters, since it has to tell an author what ticking
    //the box will actually do to this particular asset.
    naturalHzForHeight: naturalHzForHeight,
    leafScaleForHeight: leafScaleForHeight,
    hierarchyForHeight: hierarchyForHeight,
    dampingForHeight: dampingForHeight,
    swayFrac: swayFrac,
    stiffnessForHeight: stiffnessForHeight,
    scaleForHeight: scaleForHeight,
    PERIOD: PERIOD,
    MAX_OCTAVES: MAX_OCTAVES,
    KOLMOGOROV_GAIN: KOLMOGOROV_GAIN,
    OCTAVE_ROT: OCTAVE_ROT,
    ROT_C: ROT_C,
    ROT_S: ROT_S
  };

})();
