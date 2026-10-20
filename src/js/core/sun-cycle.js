//core/sun-cycle — a fictional sun on a slider: where it is, and what colour it is there.
//
//This is NOT astronomy. The insolation bake has a real ephemeris (A-Starry-Sky's WASM,
//see editor/src/insolation-worker.js) because "how many minutes of sun does this hillside
//get in a year" is a question about a real place. This file answers a different question —
//"drag the sun across the sky and show me the land" — and for that a real ephemeris is
//worse than useless: it makes you pick a date and a latitude before you can see a sunset.
//So: one slider, sunrise to sunset, on a clean great-circle arc.
//
//The arc. `time` runs 0 (rise) → 0.5 (culmination) → 1 (set). Take R = the horizontal
//unit vector at the rise azimuth (heading − 90°) and P = the unit vector at the heading
//azimuth, `arc`° above the horizon. R·P = 0 (R is horizontal and perpendicular to the
//heading; P has no component along R), so
//      dir(u) = cos(u)·R + sin(u)·P,   u = time·π
//is a unit great circle from the eastern horizon, through a culmination of exactly `arc`
//degrees, down to the western horizon — which is what the sun actually does. Azimuth and
//altitude both fall out; nothing is fudged.
//
//The colour. Sunlight reddens at the horizon because it crosses more air (Kasten–Young
//airmass) and air scatters blue out of the beam far harder than red (Rayleigh, ~λ⁻⁴, plus
//a weaker ~λ⁻¹·³ aerosol term). Transmittance per channel is exp(−τ·m); the hue is that
//vector normalized, and the dimming is its luminance relative to the zenith's. So the
//warm-at-sunset colouring is derived, not art-directed — one knob (`turbidity`) hazes it.
//What this does NOT model: multiple scattering. A real hazy sunset whitens out around the
//sun; here haze only dims and warms the beam. Beam extinction is the part that matters for
//lighting the land, which is all this file is for.
//
//Angle convention is HorizonShadow.sunAngles': azimuth 0 = North (+Z), clockwise through
//East (+X); altitude 0 = horizon, +90° = zenith. `direction` points TOWARD the sun (it is
//the shader's L), so terrain.frag's horizon shadow reads it with no conversion at all.
//
//Pure ES5, no THREE, no DOM — Node-testable like core/acoustics.js.

ALand.core = ALand.core || {};

ALand.core.SunCycle = {

  DEFAULTS: {
    time:      0.5,    //0 = rise, 0.5 = culmination, 1 = set
    arc:       60,     //degrees: how high the sun gets at culmination (its "season")
    heading:   180,    //degrees: compass azimuth it culminates at. 180 = due South.
    intensity: 3.0,    //directional-light intensity at the zenith; the curve dims from here
    turbidity: 2.0,    //1 = pristine mountain air, 2 = ordinary, 6+ = hazy/dusty
    ambient:   0.35    //sky fill, as a fraction of `intensity`
  },

  //Rayleigh optical depth at unit airmass for R/G/B (680/550/450 nm), from Hansen &
  //Travis τ = 0.008735·λ⁻⁴·⁰⁸ (λ in µm). Blue is 4.5× red — the whole sunset in one line.
  TAU_RAYLEIGH: [0.0507, 0.1001, 0.2271],
  //Aerosol (haze/dust) at turbidity 1: much flatter in λ (~λ⁻¹·³) than Rayleigh. It still
  //DIMS and warms the beam — the whitening of a real hazy sunset comes from multiple
  //scattering into the aureole around the sun, which is a sky effect we don't model.
  TAU_AEROSOL:  [0.0403, 0.0500, 0.0649],

  //--- geometry ---------------------------------------------------------------

  //Unit vector TOWARD the sun. Below-horizon times (time outside [0,1]) are legal and give
  //a negative y — the caller decides whether that means "night" (see evaluate).
  direction: function(time, arc, heading){
    var u   = _scNum(time, 0.5) * Math.PI;
    var a   = _scNum(arc, 60) * Math.PI / 180;
    var hd  = _scNum(heading, 180) * Math.PI / 180;
    var cu  = Math.cos(u), su = Math.sin(u);
    var ca  = Math.cos(a), sa = Math.sin(a);
    //R = horizontal at (heading − 90°); P = at heading, `arc` up. Azimuth 0 = +Z, cw → +X,
    //so a compass bearing b is (sin b, 0, cos b).
    var rx = Math.sin(hd - Math.PI / 2), rz = Math.cos(hd - Math.PI / 2);
    var px = Math.sin(hd) * ca,          pz = Math.cos(hd) * ca;
    return { x: cu * rx + su * px, y: su * sa, z: cu * rz + su * pz };
  },

  //{azimuth, altitude} in radians, same convention as HorizonShadow.sunAngles.
  angles: function(time, arc, heading){
    var d = this.direction(time, arc, heading);
    return {
      azimuth:  Math.atan2(d.x, d.z),
      altitude: Math.atan2(d.y, Math.sqrt(d.x * d.x + d.z * d.z))
    };
  },

  //--- atmosphere -------------------------------------------------------------

  //Relative airmass (1 at the zenith). Kasten & Young 1989 — the plain 1/sin(alt) secant
  //diverges at the horizon, where all the interesting colour is; this saturates near 38.
  airmass: function(altRad){
    var deg = altRad * 180 / Math.PI;
    if(deg < -1) return 40;
    var s = Math.sin(Math.max(altRad, -0.0175));
    var m = 1 / (s + 0.50572 * Math.pow(Math.max(deg, -1) + 6.07995, -1.6364));
    return m > 40 ? 40 : m;
  },

  //Per-channel beam transmittance at this altitude. Not normalized: its magnitude IS the
  //dimming and its direction IS the hue.
  transmittance: function(altRad, turbidity){
    var m = this.airmass(altRad), t = _scNum(turbidity, 2), out = [0, 0, 0];
    for(var i = 0; i < 3; i++)
      out[i] = Math.exp(-(this.TAU_RAYLEIGH[i] + t * this.TAU_AEROSOL[i]) * m);
    return out;
  },

  //The sun's colour: transmittance renormalized so the brightest channel is 1 (the dimming
  //rides on `intensity` instead, so the two are independently tweakable).
  sunColor: function(altRad, turbidity){
    var c = this.transmittance(altRad, turbidity);
    var mx = Math.max(c[0], Math.max(c[1], c[2]));
    if(!(mx > 1e-6)) return { r: 1, g: 0.35, b: 0.1 };   //airmass ceiling: dead-red limit
    return { r: c[0] / mx, g: c[1] / mx, b: c[2] / mx };
  },

  //Sky fill: the light that DIDN'T make it through the beam has to go somewhere, and where
  //it goes is the sky. So the ambient is (roughly) the complement of the transmittance —
  //blue when the sun is high (blue was scattered out), orange-grey at sunset (by then even
  //red is scattering). Multiplied by how much sun is left to scatter at all.
  skyColor: function(altRad, turbidity){
    var c = this.transmittance(altRad, turbidity);
    var s = { r: 1 - c[0], g: 1 - c[1], b: 1 - c[2] };
    var mx = Math.max(s.r, Math.max(s.g, s.b));
    if(!(mx > 1e-6)) return { r: 0.55, g: 0.75, b: 1 };
    return { r: s.r / mx, g: s.g / mx, b: s.b / mx };
  },

  //--- the whole state, from the slider ---------------------------------------

  //Everything a viewport needs for one slider position. `intensity` is 0 below the horizon
  //but fades over the last 2° rather than snapping (there is no such thing as the sun
  //switching off), so dragging past the end goes to night instead of to black-and-hard.
  evaluate: function(p){
    p = p || {};
    var d = this.DEFAULTS;
    var time      = _scNum(p.time,      d.time);
    var arc       = _scNum(p.arc,       d.arc);
    var heading   = _scNum(p.heading,   d.heading);
    var base      = _scNum(p.intensity, d.intensity);
    var turbidity = Math.max(0, _scNum(p.turbidity, d.turbidity));
    var ambFrac   = _scNum(p.ambient,   d.ambient);

    var dir = this.direction(time, arc, heading);
    var alt = Math.atan2(dir.y, Math.sqrt(dir.x * dir.x + dir.z * dir.z));
    var az  = Math.atan2(dir.x, dir.z);

    //Dimming: luminance of the transmitted beam, relative to a zenith sun in the same air.
    var c    = this.transmittance(alt, turbidity);
    var z    = this.transmittance(Math.PI / 2, turbidity);
    var lum  = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    var lumZ = 0.2126 * z[0] + 0.7152 * z[1] + 0.0722 * z[2];
    var dim  = lumZ > 1e-6 ? lum / lumZ : 0;
    var fade = _scClamp01((alt + 0.035) / 0.035);        //0 at −2°, 1 at the horizon

    var sun = this.sunColor(alt, turbidity);
    var sky = this.skyColor(alt, turbidity);
    //Night keeps a sliver of moonish blue fill rather than going to a black screen.
    var ambI = base * ambFrac * (0.12 + 0.88 * _scClamp01(0.35 + alt * 2));

    //What the viewport paints behind the land (background + fog). The sky near a low sun
    //takes the sun's own colour — that IS the sunset — and the whole vault darkens as the
    //sun drops. Hue and brightness are carried separately above precisely so this can mix
    //them itself; a background is a colour, not an irradiance.
    var hz  = 1 - _scClamp01(alt / (20 * Math.PI / 180));       //1 at the horizon, 0 above 20°
    var lum = 0.10 + 0.90 * _scClamp01(Math.sin(Math.max(alt, 0)) * 1.6);
    var bg  = {
      r: (sky.r + (sun.r - sky.r) * 0.7 * hz) * lum,
      g: (sky.g + (sun.g - sky.g) * 0.7 * hz) * lum,
      b: (sky.b + (sun.b - sky.b) * 0.7 * hz) * lum
    };

    return {
      time: time, azimuth: az, altitude: alt, direction: dir,
      color: sun, hex: _scHex(sun),
      intensity: base * dim * fade,
      sky: sky, skyHex: _scHex(sky),
      bg: bg, bgHex: _scHex(bg),
      ambient: sky, ambientHex: _scHex(sky), ambientIntensity: ambI,
      airmass: this.airmass(alt),
      //Clock face for the UI. The arc is a half-day, so map it onto 06:00 → 18:00.
      clock: _scClock(6 + time * 12)
    };
  },

  clock: function(time){ return _scClock(6 + _scNum(time, 0.5) * 12); },

  //--- time of day, for sound ---------------------------------------------------
  //A playlist or emitter can be limited to Dawn / Day / Dusk / Night (the "Situations" in
  //the editor), and echo-engine judges that against `timeOfDay` in its condition context.
  //This is the one place that turns a sun into that word, so a shipped world (land-terrain
  //api.getTimeOfDay) and the editor's Listen preview cannot disagree about it.
  //
  //Twilight is CIVIL twilight: the sun within TWILIGHT_DEG of the horizon, above or below.
  //Inside it, rising is Dawn and setting is Dusk. When which way the sun is going cannot be
  //told (a sky on a paused clock), the answer is null — UNKNOWN — and echo then leaves dawn-
  //and dusk-only sounds permissive rather than guessing them silent.
  TWILIGHT_DEG: 6,

  //'dawn' | 'day' | 'dusk' | 'night', or null. `rising`: true / false / null (unknown).
  period: function(altRad, rising){
    if(typeof altRad !== 'number' || !isFinite(altRad)) return null;
    var band = this.TWILIGHT_DEG * Math.PI / 180;
    if(altRad > band) return 'day';
    if(altRad < -band) return 'night';
    if(rising === true) return 'dawn';
    if(rising === false) return 'dusk';
    return null;
  },

  //The period for THIS file's sun (params as evaluate takes them). Its arc runs rise → set
  //as `time` goes 0 → 1, so the sun is climbing exactly while time < 0.5.
  periodAt: function(p){
    p = p || {};
    var d = this.DEFAULTS, time = _scNum(p.time, d.time);
    var alt = this.angles(time, _scNum(p.arc, d.arc), _scNum(p.heading, d.heading)).altitude;
    return this.period(alt, time < 0.5);
  }
};

function _scNum(v, dflt){ v = +v; return isFinite(v) ? v : dflt; }
function _scClamp01(v){ return v < 0 ? 0 : (v > 1 ? 1 : v); }

//The colours above are LINEAR (they are transmittances — ratios of radiance). A CSS hex is
//sRGB, and so is THREE.Color's hex-string constructor, so encode on the way out: a swatch
//that skipped this reads far too dark, and `new THREE.Color(hex)` round-trips back to the
//linear value we started from. Anything handing a colour to three directly should use the
//linear {r,g,b} and setRGB, not this.
function _scHex(c){
  var f = function(v){
    v = _scClamp01(v);
    var s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    var n = Math.round(s * 255).toString(16);
    return n.length < 2 ? '0' + n : n;
  };
  return '#' + f(c.r) + f(c.g) + f(c.b);
}

function _scClock(hours){
  var h = Math.floor(hours), m = Math.round((hours - h) * 60);
  if(m === 60){ m = 0; h++; }
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}
