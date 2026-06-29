//SunPosition — thin, PURE wrapper that turns the A-Starry-Sky WASM state-engine
//into a sun (altitude, azimuth) sampler for insolation bakes.
//
//WHY THIS EXISTS. The vendored state-engine (state-engine.js + .wasm, lifted from
//A-Starry-Sky/dist/wasm) is the validated Meeus/VSOP87 engine the whole ~/CLAUDE.md
//targets. It already computes the Sun's EQUATORIAL position to arcsecond precision,
//but it never emits horizon coordinates — the A-Starry-Sky *JavaScript* layer did
//the alt/az conversion itself, for live rendering. We don't want its live-render /
//autoexposure / hemispherical-lighting machinery; for an insolation bake we only
//need, per time sample: where is the sun in the local sky? So this module reuses the
//engine for the hard part (RA/Dec/sidereal time) and owns the cheap horizon step.
//
//ENGINE CONTRACT (see SkyState.cpp::updateHeap32Memory + AstroTime.cpp). After
//_setupSky(lat, lon, Y,M,D,h,m,s, ptr) then _updateSky(Y,M,D,h,m,s), the 27-float
//heap block at `ptr` holds (radians, except where noted):
//    [0]  sun.rightAscension          [1]  sun.declination
//    [14] localApparentSiderealTime   [16] sun.scale (= AVG_SOLAR_DIST / distance)
//The engine treats the Y/M/D/h/m/s it is given as the UTC civil time used to build
//the Julian Day (its "...TZ" method name is vestigial — it applies no offset), and
//LAST = GAST + longitude with EAST-POSITIVE longitude in degrees. So we feed it true
//UTC components and the observer's signed longitude, and everything lines up.
//
//PURITY. No DOM, no Three, no importScripts. The caller supplies an already-
//instantiated Emscripten `Module` (the browser worker gets it via importScripts; the
//Node validation harness injects it). That keeps this file identically runnable in a
//Web Worker and under Node — exactly the split ErosionBake.js uses against its worker.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};
ALand.runtime.terrain.astro = ALand.runtime.terrain.astro || {};

(function(){
  var A = ALand.runtime.terrain.astro;
  var DEG2RAD = Math.PI / 180;
  var TWO_PI = Math.PI * 2;
  var NUM_ASTRO_FLOATS = 27;       //matches NUMBER_OF_ASTRONOMICAL_FLOATS in the worker.
  var BYTES_PER_FLOAT = 4;

  //--- pure horizon transform -------------------------------------------------
  //Equatorial (RA, Dec) + local apparent sidereal time + latitude → horizon
  //(altitude, azimuth). All inputs/outputs in RADIANS. Azimuth is returned as a
  //COMPASS bearing: 0 = North, increasing clockwise through East (π/2), South (π),
  //West (3π/2) — the convention the insolation/wind LayerMask sliders already use
  //(azimuth 0 = N). Standard Meeus 13.5/13.6: the textbook A is measured from the
  //SOUTH towards the West, so we add π to land on a from-North bearing.
  function horizonFromEquatorial(raRad, decRad, lastRad, latRad){
    var H = lastRad - raRad;                       //local hour angle.
    var sinLat = Math.sin(latRad), cosLat = Math.cos(latRad);
    var sinDec = Math.sin(decRad), cosDec = Math.cos(decRad);
    var sinH = Math.sin(H), cosH = Math.cos(H);

    var altitude = Math.asin(sinLat * sinDec + cosLat * cosDec * cosH);
    //A from South, +toward West.
    var aSouth = Math.atan2(sinH, cosH * sinLat - (sinDec / cosDec) * cosLat);
    var azimuth = aSouth + Math.PI;                //South-ref → North-ref compass bearing.
    azimuth = azimuth % TWO_PI;
    if(azimuth < 0) azimuth += TWO_PI;
    return { altitude: altitude, azimuth: azimuth };
  }
  A.horizonFromEquatorial = horizonFromEquatorial;

  //Split a JS Date's UTC fields into the calendar tuple the engine consumes. We use
  //the getUTC* family deliberately: the engine builds its Julian Day from these as a
  //UTC instant, so reading anything timezone-local (as A-Starry-Sky's own worker did)
  //would shift the result by the runtime's offset.
  function utcTuple(date){
    return {
      year:   date.getUTCFullYear(),
      month:  date.getUTCMonth() + 1,        //engine months are 1-based.
      day:    date.getUTCDate(),
      hour:   date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds() + date.getUTCMilliseconds() * 0.001
    };
  }
  A.utcTuple = utcTuple;

  //--- sampler ----------------------------------------------------------------
  //createSampler(Module, latitudeDeg, longitudeDeg) → a reusable sampler bound to one
  //observer location. Allocates the engine's 27-float heap block ONCE and runs
  //_setupSky ONCE (location-fixing, plus all the one-time orbital-constant init);
  //thereafter sample(date) is just _updateSky + a heap read, which is what makes a
  //many-thousand-sample annual bake affordable. longitude is EAST-POSITIVE degrees.
  function createSampler(Module, latitudeDeg, longitudeDeg){
    if(!Module || typeof Module._setupSky !== 'function'){
      throw new Error('SunPosition.createSampler: a runtime-initialized state-engine Module is required.');
    }
    var latRad = latitudeDeg * DEG2RAD;
    var ptr = Module._malloc(NUM_ASTRO_FLOATS * BYTES_PER_FLOAT);
    //A nominal epoch just to prime setup; the real instant is set by each sample().
    Module._setupSky(latitudeDeg, longitudeDeg, 2000, 1, 1, 12, 0, 0.0, ptr);
    var base = ptr / BYTES_PER_FLOAT;             //float-indexed offset into HEAPF32.

    function sample(date){
      var t = utcTuple(date);
      Module._updateSky(t.year, t.month, t.day, t.hour, t.minute, t.second);
      var heap = Module.HEAPF32;                  //re-read every call: the heap can grow/detach.
      var raRad   = heap[base + 0];
      var decRad  = heap[base + 1];
      var lastRad = heap[base + 14];
      var scale   = heap[base + 16];
      var hz = horizonFromEquatorial(raRad, decRad, lastRad, latRad);
      return {
        altitude: hz.altitude,                    //radians, +above horizon.
        azimuth:  hz.azimuth,                      //radians, compass bearing from North.
        ra:       raRad,
        dec:      decRad,
        last:     lastRad,
        scale:    scale                            //AVG_SOLAR_DIST / distance; >1 = nearer than mean.
      };
    }

    function dispose(){
      if(ptr){ Module._free(ptr); ptr = 0; }
    }

    return { sample: sample, dispose: dispose, latitude: latitudeDeg, longitude: longitudeDeg };
  }
  A.createSampler = createSampler;
})();
