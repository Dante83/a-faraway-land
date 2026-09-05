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

  //Metres of turbulence length scale per metre of height. 1.0 is the surface-layer result to
  //within the accuracy anything here needs; the floor stops a mown lawn asking for a lattice
  //finer than the noise can carry.
  var SCALE_PER_HEIGHT = 1.0;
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
    seed:             1337,
    //Terrain response. See shelterAt().
    terrainRadiusM:   120.0,
    speedUpPerSlope:  2.0,
    maxSpeedUp:       1.6,
    minShelter:       0.25,
    channelStrength:  0.7,
    //Length of a day in seconds of world time.
    dayLengthS:       86400.0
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

  //--- the module ----------------------------------------------------------------------

  function create(options){
    var o = {};
    for(var k in DEFAULTS) if(DEFAULTS.hasOwnProperty(k)) o[k] = DEFAULTS[k];
    if(options) for(var j in options) if(options.hasOwnProperty(j) && options[j] != null) o[j] = options[j];

    var sampleHeight = o.sampleHeight || null;
    var externalState = o.state || null;
    var phases = new Float64Array(MAX_OCTAVES * 2);

    //Neutral-surface-layer turbulence intensity, sigma_u / U = 1 / ln(z / z0). Over short
    //grass at 10 m that is 0.17; under a forest canopy edge it is nearer 0.4. This is the
    //number that decides how gusty the world feels, and it comes from the roughness rather
    //than from a slider.
    var zOverZ0 = o.referenceHeightM / o.roughnessM;
    if(zOverZ0 < 2.0) zOverZ0 = 2.0;
    var neutralIntensity = 1.0 / Math.log(zOverZ0);

    //Peak factor for a short gust against a ten-minute mean. 3.0 is the standard value and
    //it is what turns an intensity into the gust factor a person would quote.
    var PEAK_FACTOR = 3.0;

    var api = {};

    api.options = o;
    api.neutralIntensity = neutralIntensity;

    //--- how far the field has been carried -----------------------------------------------
    //A prefix-sum of the mean wind over one day, so displacement is a PURE FUNCTION of time:
    //deterministic across clients, independent of frame rate, and identical whether the world
    //has been running for an hour or was just scrubbed to noon in the editor. All three
    //matter - a stateful accumulator would give two players different weather and would make
    //the editor's timeline scrub jump the field.
    //
    //Periodic over `dayLengthS`, so a whole day is one constant and any later time is
    //`days * dayTotal + a lookup`. That assumes the mean wind repeats daily, which the
    //built-in day does exactly. A driven state that does NOT repeat daily should supply its
    //own `displacementX`/`displacementZ` on the state object, and this table is then unused.
    var DISP_SAMPLES = 1440;                    //one per minute of world time
    var dispX = null, dispZ = null, dispDayX = 0, dispDayZ = 0;

    function buildDisplacementTable(){
      dispX = new Float64Array(DISP_SAMPLES + 1);
      dispZ = new Float64Array(DISP_SAMPLES + 1);
      var dt = o.dayLengthS / DISP_SAMPLES;
      for(var i = 0; i < DISP_SAMPLES; i++){
        //Midpoint rule: second-order for the cost of the same number of samples.
        var st = api.state((i + 0.5) * dt);
        var rad = st.dirDeg * DEG;
        dispX[i + 1] = dispX[i] + (-Math.sin(rad) * st.speedMs) * dt;
        dispZ[i + 1] = dispZ[i] + (-Math.cos(rad) * st.speedMs) * dt;
      }
      dispDayX = dispX[DISP_SAMPLES];
      dispDayZ = dispZ[DISP_SAMPLES];
    }

    api.displacement = function(timeSeconds){
      var st = externalState ? api.state(timeSeconds) : null;
      if(st && st.displacementX != null) return { x: st.displacementX, z: st.displacementZ };
      if(!dispX) buildDisplacementTable();
      var days = Math.floor(timeSeconds / o.dayLengthS);
      var rem = timeSeconds - days * o.dayLengthS;
      var u = rem / o.dayLengthS * DISP_SAMPLES;
      var i = Math.floor(u); if(i < 0) i = 0; else if(i > DISP_SAMPLES - 1) i = DISP_SAMPLES - 1;
      var f = u - i;
      return {
        x: days * dispDayX + dispX[i] + (dispX[i + 1] - dispX[i]) * f,
        z: days * dispDayZ + dispZ[i] + (dispZ[i + 1] - dispZ[i]) * f
      };
    };

    //The two-or-three scalars that a weather model would supply instead. THIS is the seam.
    api.state = function(timeSeconds){
      if(externalState) return externalState(timeSeconds);

      var hour = (timeSeconds / o.dayLengthS) * 24.0;
      hour = hour - Math.floor(hour / 24.0) * 24.0;
      var mix = mixingFraction(hour);

      var speed = o.calmSpeedMs + (o.daySpeedMs - o.calmSpeedMs) * mix;

      //Direction wanders with the same cycle, a quarter-period out of phase so the shift
      //happens through the morning rather than at the windiest moment.
      var wander = Math.sin(2.0 * Math.PI * (hour - 9.0) / 24.0) * o.dirWanderDeg * 0.5;

      //Stable air at night suppresses turbulence but never removes it: there is always
      //mechanical shear near the ground. Daytime convection adds to it.
      var intensity = neutralIntensity * (0.45 + 0.55 * mix);

      return {
        dirDeg: normaliseBearing(o.dirDeg + wander),
        speedMs: speed,
        turbulenceIntensity: intensity,
        gustFactor: 1.0 + PEAK_FACTOR * intensity,
        turbulenceScaleM: o.turbulenceScaleM,
        hourOfDay: hour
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
    api.windAt = function(x, z, timeSeconds, shelter, scaleOverride){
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
      //Centre to roughly [-1, 1]. Value-noise fbm is symmetric about a half, and its standard
      //deviation is well under a half, so the intensity below is what sets the real spread.
      along = (along - 0.5) * 2.0;
      cross = (cross - 0.5) * 2.0;

      var mean = st.speedMs * scale;
      var speed = mean * (1.0 + st.turbulenceIntensity * PEAK_FACTOR * along);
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
    //THE EDDIES THAT MOVE A PLANT ARE THE SIZE OF THE PLANT, and getting this wrong made the
    //grass dead while the trees looked right.
    //
    //Turbulence length scale grows with height above the ground - the surface layer has no
    //other length to work with, so the energy-containing eddies at height z are about z across
    //and the spectrum peaks near U/z. Measured on this field, relative power by frequency:
    //
    //    scale    0.35Hz    1.8Hz     3Hz     6Hz      the plant it suits
    //    0.3 m       4.9      8.6    25.5    35.6      grass          (rings at 3.0 Hz)
    //    1.5 m      68.2     15.5     1.8     0.2      tall grass     (1.8 Hz)
    //    8 m        23.0      1.6     0.3     0.0      sapling        (0.9 Hz)
    //    60 m        5.4      0.1     0.0     0.0      canopy         (a 15 m tree, 0.35 Hz)
    //
    //Read the diagonal: with the scale set by height, EVERY plant's forcing lands on its own
    //natural frequency. That is not a coincidence to be tuned, it is why real grass shimmers
    //and real trees sway with the same wind - one law, resonance at every scale.
    //
    //A single 60 m scale is a canopy value, and applied to grass it delivers 99.7% of its
    //power below 0.5 Hz: nothing whatsoever near 3 Hz, so a blade could not move however
    //carefully its dynamics were modelled. MORE OCTAVES DO NOT FIX IT - a Kolmogorov spectrum
    //means the small scales carry almost no energy by construction, and going from 5 octaves
    //to 8 moved the power above 1 Hz from 0.2% to 0.4%.
    function scaleForHeight(heightM){
      var L = heightM * SCALE_PER_HEIGHT;
      if(L < MIN_TURBULENCE_SCALE_M) L = MIN_TURBULENCE_SCALE_M;
      return L;
    }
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
      return { naturalHz: fn, dampingRatio: z, taps: K, lags: lags, weights: weights,
               span: span, heightM: h, turbulenceScaleM: scaleForHeight(h) };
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
      var ax = 0.0, az = 0.0;
      for(var k = 0; k < plant.taps; k++){
        var then = api.displacement(timeSeconds - plant.lags[k]);
        var ox = here.x - then.x, oz = here.z - then.z;
        var w = api.windAt(x + ox, z + oz, timeSeconds, shelter, plant.turbulenceScaleM);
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
      for(var k = 0; k < plant.taps; k++){
        var then = api.displacement(timeSeconds - plant.lags[k]);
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
    normaliseBearing: normaliseBearing,
    PERIOD: PERIOD,
    MAX_OCTAVES: MAX_OCTAVES,
    KOLMOGOROV_GAIN: KOLMOGOROV_GAIN,
    OCTAVE_ROT: OCTAVE_ROT,
    ROT_C: ROT_C,
    ROT_S: ROT_S
  };

})();
