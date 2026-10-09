//SkyPhotometry — how much light the sky is actually delivering, in lux.
//
//WHY THIS EXISTS. Every other quantity in a-land is already SI. `core/lights.js:9-13` says it
//outright: authored point/spot intensity IS candela and area IS nits, r155+ semantics, handed
//to three untouched. `LightBake` bakes over `irradianceRange` lux and terrain.frag reads
//`bakedIrr = gi*gi*u_lightRange` in lux. The ONE thing that was never in SI is the sun and sky
//themselves, because those come from a-starry-sky, whose directional light sits at an intensity
//of a few units chosen to look right against a fixed `exposure: 1`.
//
//The consequence is not subtle. A default 100 cd bulb one metre away delivers 100 lux; the
//noon sun, at intensity ~3-4, delivers 3-4. Every lamp in every world has been ~25x brighter
//than daylight, and every attempt to tune the two against each other has been a fight with
//arithmetic rather than with taste. This module is the missing number.
//
//WHAT IT IS NOT. It is not an atmosphere model competing with a-starry-sky's. a-starry-sky
//renders the sky's APPEARANCE and it is good at that; nothing here changes a pixel of the dome.
//This is the MAGNITUDE that appearance stands for, which the shipped library does not publish
//(`StarrySky.Methods` on v1.2.0 has ten keys and none is a lighting budget — that arrived only
//on the unmerged branches). So a-land computes it.
//
//WHERE THE NUMBERS COME FROM, AND WHY YOU CAN TRUST THE ANCHOR. Exactly one constant is load-
//bearing, and it is checked rather than asserted: top-of-atmosphere solar illuminance. Bruneton's
//published spectral-radiance-to-luminance factors, applied to his TOA spectral irradiance at
//680/550/440 nm, give 132,541 lux against a published extraterrestrial solar illuminance of
//~133,000 (0.3%). That check is reproduced in the test. Everything else is a transmittance —
//a dimensionless ratio — hanging off that one number.
//
//AND THE HUE IS NOT NEW. Air mass and the per-channel optical depths come from
//`ALand.core.SunCycle` (`airmass()`, `TAU_RAYLEIGH`, `TAU_AEROSOL`), which a-land has always
//used to colour its sun and sky. Reusing them rather than deriving a second set means this
//module cannot disagree with the look the editor already previews: only the MAGNITUDE becomes
//physical, the colour behaviour is the one that already shipped.

ALand.runtime = ALand.runtime || {};

(function(){

  //--- the anchor -----------------------------------------------------------------------------
  //
  //Lifted verbatim from precomputed_atmospheric_scattering/webgl/atmosphere_shader.txt:123-124
  //(and from green-field-test/exposure-cal.js:44-46, where they were first verified). We use the
  //same atmosphere model, so they apply directly.
  var E_TOA          = [1.474000, 1.850400, 1.911980];             //W/m^2/nm at 680/550/440 nm
  var SUN_RAD_TO_LUM = [98242.786222, 69954.398112, 66475.012354];
  var Y_WEIGHTS      = [0.2126, 0.7152, 0.0722];                   //CIE Y from linear sRGB

  //Extraterrestrial solar illuminance, per channel. Y-weights to 132,541 lux.
  var TOA_LUX = [E_TOA[0] * SUN_RAD_TO_LUM[0],
                 E_TOA[1] * SUN_RAD_TO_LUM[1],
                 E_TOA[2] * SUN_RAD_TO_LUM[2]];

  //--- the exposure equation ------------------------------------------------------------------
  //
  //ISO 12232 saturation-based speed — the one Frostbite, Filament and Unreal all use, and the
  //reason the number comes from a standard instead of from someone's eyes.
  //
  //  EV100    = log2(L * S / K)      S = 100 (ISO), K = 12.5 (reflected-light meter constant)
  //  exposure = 1 / (q * 2^EV100)    q = 1.2 (78/q with q = 0.65: lens transmission + vignetting)
  //
  //The property that makes this the right convention for a three.js scene: an 18% Lambertian
  //card under the metered condition lands at 12.5/1.2/100 = 0.1042 scene-linear, and three's
  //ACES fit takes that to ~0.0998 display-linear = 89/255 sRGB. That reproduces the canonical
  //"18% grey renders to 10% display linear", which is what the curve expects on its input.
  var ISO = 100.0, K_METER = 12.5, Q_LENS = 1.2;

  //METER OFF 0.18, NOT OFF THE TERRAIN'S ALBEDO. Tempting to use LightBake.DEFAULT_ALBEDO so
  //the meter sees "the actual ground" — but then two worlds with different splat maps expose
  //differently, and that reads as a rendering bug rather than as a choice. 0.18 is the grey card.
  var MID_GREY = 0.18;

  //NIGHT IS AN ARTISTIC DECISION AND IT BELONGS IN THE OPEN.
  //
  //A moonless clear night is about 0.0015 lux, which meters to EV100 ~= -10.5, which is an
  //exposure of ~1500 — midnight rendered as noon, every star washed out, every shadow gone.
  //That is what "physically correct auto-exposure" means if you let it run, and it is not what
  //anyone means by night. So the meter has to be disbelieved somewhere.
  //
  //A HARD FLOOR IS THE WRONG WAY TO DISBELIEVE IT, and this is worth writing down because it is
  //the obvious first answer. A floor at EV100 4 puts a full moon's ground — 0.22 lux, albedo
  //0.3, so 0.021 cd/m^2 — at 1.1e-3 scene-linear, which is black. The floor would have to sit
  //near EV100 0 to make moonlight visible at all, and by then it is not floored during twilight,
  //which is where it was supposed to help.
  //
  //PARTIAL ADAPTATION instead: below a night reference, move only a FRACTION of the way toward
  //what the meter says. That compresses fifteen stops of real night into a few stops of rendered
  //night while keeping the ORDER intact — a full moon still reads brighter than a new moon,
  //which a floor destroys by flattening both onto the same value.
  //
  //The two constants are a-starry-sky's own (its `nightReferenceEV100` and `nightAdaptation` on
  //the lighting branches), deliberately: if that library's budget ever does arrive, the two
  //exposure curves should agree rather than fight. Its author has also already found that 0.7
  //leaves the moonlit/moonless spread wider than the eye expects — so this is the knob to turn
  //when night reads wrong. HIGHER = the exposure follows the meter further = a brighter night
  //(1 is the literal meter, midnight as noon); LOWER = darker, and a narrower spread.
  //
  //0.7 → 0.85, 2026-10-06 (Dante: "even on a full moon the world is REALLY dark… I got lost in
  //the forest"). Measured on peaceful-island at full moon: metered EV100 −4.1, rendered −0.48
  //at 0.7 — 3.6 stops under the grey card, and the ACES toe crushed what was left to ~1/255 on
  //the ground. 0.85 renders it at −2.3 (1.8 stops under, ~3.5x the exposure); a moonless night
  //still lands on EV_FLOOR, so a full moon reads clearly brighter than a new one.
  //THE EYE HAS LIMITS, AND THIS IS WHERE THEY LIVE. A real eye adapts only so far, and it pays for
  //what it gains: full dark adaptation takes 20-30 minutes, and below ~0.01 cd/m^2 vision goes
  //rod-only (scotopic) — colour drains out, blues hold on longest (the Purkinje shift), detail
  //softens. So a moonlit field is SEEN, but as a grey-blue, low-detail world, never as a dim
  //copy of day. Two consequences for tuning:
  //  - don't push NIGHT_ADAPT toward 1 to "fix" a dark night: the eye never adapts that far, and
  //    EV_FLOOR is the hard stop where it gives up entirely;
  //  - if night must be BRIGHTER to be playable, take the colour away as it brightens (a mesopic
  //    desaturation/blue shift on the shaded output), so it still reads as night. Not built yet.
  //⚠ The meter believes in a CLEAR moon. Under a cloud deck the beam is mostly gone and the
  //ground is darker again than this predicts — metering the cloud transmittance at the camera
  //is the next step if overcast nights still read black.
  //
  //LIVE: evaluate() reads the exported P.NIGHT_ADAPT / P.NIGHT_REF_EV / P.EV_FLOOR / P.EV_CEIL,
  //so `ALand.runtime.SkyPhotometry.NIGHT_ADAPT = 0.9` in the console retunes the next frame.
  var NIGHT_REF_EV = 8.0;
  var NIGHT_ADAPT  = 0.85;
  var EV_FLOOR = -6.0;     //a starless overcast night; below this there is nothing left to see
  var EV_CEIL  = 17.0;     //snow at noon, before the meter starts crushing it

  //--- twilight -------------------------------------------------------------------------------
  //
  //Below about +10 degrees the scattered-out-beam model stops being usable: its sin(altitude)
  //factor drives the sky to ZERO at the horizon, where the real sky is still delivering a few
  //hundred lux and where every interesting lighting moment happens. Worse, an illuminance that
  //reaches zero makes EV100 diverge, so the whole exposure chain needs a special case exactly
  //where it is most visible.
  //
  //So below +10 degrees we stop modelling and start interpolating published measurements of
  //horizontal illuminance from the sky alone. These are the standard twilight figures — 400 lux
  //at sunset, 3.4 at the end of civil twilight, 0.008 at nautical, 0.0006 at astronomical.
  //Interpolated in LOG illuminance against altitude, because the quantity spans six decades and
  //a linear interpolation between 400 and 3.4 is a straight line through nothing.
  var TWILIGHT = [           //solar altitude (deg), horizontal illuminance from the sky (lux)
    [ 10.0, 12000.0 ],
    [  5.0,  4000.0 ],
    [  2.0,  1500.0 ],
    [  0.0,   400.0 ],
    [ -3.0,    50.0 ],
    [ -6.0,     3.4 ],
    [-12.0,     0.008 ],
    [-18.0,     0.0006 ]
  ];
  //CROSSFADE, DO NOT SWITCH. The two branches meet at a value but not at a slope, and the eye
  //reads the slope.
  //
  //Measured at the hard 10-degree handover the first version used: the analytic side was falling
  //at 0.064 stops per degree of altitude and the table side at 0.317 — so the rate at which the
  //whole world darkens QUINTUPLED in a single frame, at one fixed sun angle, every dusk. It reads
  //as a distinct "boink" and then a faster fade, which is exactly how it was reported.
  //
  //The value was continuous the whole time (8428 -> 8240 -> 8218 lux across the seam), which is
  //why the no-jump test passed and why this hid: a discontinuity in the DERIVATIVE is invisible
  //to any test that only samples the function.
  //
  //Smoothstep has zero derivative at both ends of the band, so blending in log illuminance makes
  //value and slope both continuous. The band is wide because the analytic model degrades long
  //before it reaches the table's domain: its sin(altitude) falloff is partly cancelled by the
  //rising (1 - transmittance) scattering term, which flattens it well above the horizon.
  //THE BAND'S TOP MUST BE THE TABLE'S TOP. The table is flat above its highest entry (10 deg)
  //and steep below it, so the table ITSELF has a corner there. Blending across that corner just
  //moves the corner into the blend. Ending the band exactly at the anchor is what removes it:
  //smoothstep's weight AND its derivative are both zero at the band edge, so the table's corner
  //is multiplied by zero and contributes nothing to the slope. Above 10 degrees the analytic
  //model stands alone, and it is smooth there.
  var BLEND_LO = 4.0;        //below: the published table alone
  var BLEND_HI = 10.0;       //above: the analytic model alone; also the table's top entry
  var BLEND_ANCHOR = 10.0;   //where the table is scaled to agree with the analytic model

  //Starlight + airglow, always present. Not a fudge to keep the arithmetic alive — a moonless
  //overhead sky really does deliver about this much, and it is what stops globalHorizontalLux
  //from reaching zero and taking EV100 with it.
  var STARLIGHT_LUX = 0.0015;

  //--- the sky's colour after sunset ------------------------------------------------------------
  //
  //The hue below is 1 - transmittance at the SUN's altitude: the light the low beam lost to
  //scattering, which is what colours a sunlit sky. Once the sun is down the beam is gone, T is ~0
  //in every channel, and 1 - T is WHITE: the sky's light went neutral grey from sunset to sunrise
  //(measured 2026-10-03: (0.148, 0.148, 0.148) at night in a-water, whose foam then read a dull
  //grey under a deep blue dome). Real skies are not grey then. Through twilight the zenith stays
  //blue (ozone's Chappuis band absorbs the red end of the long path: the blue hour), and at night
  //the moonlit sky is simply sunlight scattered again, Rayleigh-blue. So below TWILIGHT_HUE_HI the
  //hue blends to the clear-sky blue, fully by TWILIGHT_HUE_LO, and stays there. Only the HUE moves:
  //the magnitude is still set by luma below, so the exposure and every brightness are unchanged.
  //The dusk band above TWILIGHT_HUE_HI keeps its warm loss of blue (test 10 pins that).
  var TWILIGHT_HUE_HI = 2.0;    //degrees: the sunlit-sky hue alone above this...
  var TWILIGHT_HUE_LO = -4.0;   //...the clear-sky blue alone below this (the blue hour)
  var CLEAR_SKY_HUE = [0.55, 0.75, 1.0];

  //--- the moon -------------------------------------------------------------------------------
  //
  //Full moon at the zenith delivers ~0.32 lux. Phases fall off through the standard lunar phase
  //function, NOT through the illuminated fraction: at first quarter the disc is half lit but
  //delivers ~9% of full, because the lit half is foreshortened and the surface is backscattering.
  //(1+cos a)/2 would say 50% and be wrong by more than five times, which is exactly the error
  //that makes moonlit scenes look like overcast afternoons.
  var FULL_MOON_LUX = 0.32;
  //Allen's phase law: m(a) = -12.73 + 1.4896|a| + 0.0431 a^4, a in radians, 0 = full.
  function _moonPhaseFactor(alphaRad){
    var a = Math.abs(alphaRad);
    if(a > Math.PI) a = Math.PI;
    var a4 = a * a * a * a;
    var dm = 1.4896 * a + 0.0431 * a4;     //magnitudes fainter than full
    return Math.pow(10, -0.4 * dm);
  }

  //a-starry-sky's own moonlight tint (LightingManager.js:551-553), so the two libraries agree
  //about what moonlight looks like even though only one of them says how much of it there is.
  var MOON_TINT = [0.70, 0.85, 1.00];

  //--- helpers --------------------------------------------------------------------------------

  function _num(v, d){ return (typeof v === 'number' && isFinite(v)) ? v : d; }
  function _luma(c){ return Y_WEIGHTS[0] * c[0] + Y_WEIGHTS[1] * c[1] + Y_WEIGHTS[2] * c[2]; }

  //Interpolate the twilight table at `deg`, in log illuminance. Flat outside its ends.
  //
  //MONOTONE CUBIC, NOT LINEAR, and the reason is the same one that made the 10-degree handover
  //visible: the eye reads the RATE at which the world darkens, so a corner in the derivative is
  //a "boink" even when the value itself is perfectly continuous. Straight log-linear segments
  //put such a corner at EVERY table entry — 5, 2, 0, -3, -6 degrees — so a single dusk delivers
  //five of them, each a step change in how fast the light is going.
  //
  //Fritsch-Carlson tangents: the harmonic mean of the neighbouring secants, zeroed wherever the
  //data changes direction. That gives a C1 curve which CANNOT overshoot the data — the ordinary
  //Catmull-Rom alternative would ring, and a ring here means the sky briefly brightening as the
  //sun sets, which is worse than the corner it replaces.
  var _twiTan = null;
  function _twilightTangents(){
    if(_twiTan) return _twiTan;
    //Work in (altitude ascending, log10 lux) so the maths reads normally; the table is descending.
    var n = TWILIGHT.length, x = [], y = [], i;
    for(i = n - 1; i >= 0; i--){ x.push(TWILIGHT[i][0]); y.push(Math.log10(TWILIGHT[i][1])); }
    var d = [], m = [];
    for(i = 0; i < n - 1; i++) d.push((y[i + 1] - y[i]) / (x[i + 1] - x[i]));
    m.push(d[0]);
    for(i = 1; i < n - 1; i++){
      if(d[i - 1] * d[i] <= 0){ m.push(0); continue; }      //a turn: flat tangent, no overshoot
      var h0 = x[i] - x[i - 1], h1 = x[i + 1] - x[i];
      var w0 = 2 * h1 + h0, w1 = h1 + 2 * h0;
      m.push((w0 + w1) / (w0 / d[i - 1] + w1 / d[i]));      //weighted harmonic mean
    }
    m.push(d[n - 2]);
    _twiTan = {x: x, y: y, m: m};
    return _twiTan;
  }

  function _twilightLux(deg){
    var T = TWILIGHT;
    if(deg >= T[0][0]) return T[0][1];
    if(deg <= T[T.length - 1][0]) return T[T.length - 1][1];
    var t = _twilightTangents(), x = t.x, y = t.y, m = t.m, i = 0;
    while(i < x.length - 2 && deg > x[i + 1]) i++;
    var h = x[i + 1] - x[i], s = (deg - x[i]) / h, s2 = s * s, s3 = s2 * s;
    //Standard Hermite basis.
    var logY = (2 * s3 - 3 * s2 + 1) * y[i] + (s3 - 2 * s2 + s) * h * m[i]
             + (-2 * s3 + 3 * s2) * y[i + 1] + (s3 - s2) * h * m[i + 1];
    return Math.pow(10, logY);
  }

  //The scattered-out-beam diffuse model, per channel, before the forward-scatter fraction.
  //What the beam lost is what the sky gained; how much of it arrives on a horizontal surface
  //goes as sin(altitude).
  function _diffuseRaw(sinAlt, T){
    return [TOA_LUX[0] * sinAlt * (1 - T[0]),
            TOA_LUX[1] * sinAlt * (1 - T[1]),
            TOA_LUX[2] * sinAlt * (1 - T[2])];
  }

  //Not all of it arrives: some scatters back to space, some is absorbed. One number, fitted once
  //so clear noon lands inside the published diffuse-horizontal band of 10-20 klx rather than
  //eyeballed against a screenshot.
  var FORWARD_SCATTER = 0.55;

  var P = {

    //Tunables, reachable from a panel or a test without touching the closure.
    EV_FLOOR: EV_FLOOR,
    EV_CEIL: EV_CEIL,
    NIGHT_REF_EV: NIGHT_REF_EV,
    NIGHT_ADAPT: NIGHT_ADAPT,
    SKY_MATCH_MAX: 3.0,

    //NEVER EXPOSE THE GROUND BRIGHTER THAN THE SKY THAT LIGHTS IT.
    //
    //a-land meters the world; a-starry-sky draws its own dome with its own exposure, which
    //ignores ours. The two only agree if the ground's exposure tracks the sky's, and they do not
    //at twilight. Measured on peaceful-island 2026-10-06 as P = exposure x envScale (envScale =
    //lux per unit of the captured raw dome, so P is how bright we draw the ground relative to
    //how bright the sky draws itself):
    //    noon 0.2 · 16:00 0.3 · sun +8 deg 1.25 · sunrise +3 deg 3.0 · sun -1 deg 6.2 ·
    //    sun -4 deg 12 · sun -12 deg 1.5 · midnight 1.0
    //Day and night sit within a few x of each other; TWILIGHT bulges 2-3 stops brighter — the
    //sky meters for 150 lux and lights the ground like noon, while the dome draws itself as dusk.
    //That was Dante's "dusk is..." frame (green midday grass, a rainbow mirror for a road) and his
    //"sunrise oversaturates". Physically a ground of albedo < 1 cannot out-shine the sky lighting
    //it, so P has a ceiling; SKY_MATCH_MAX is that ceiling, and it binds ONLY in the bulge —
    //noon, late afternoon, sunrise and night are below it and untouched.
    //WHY 3 AND NOT THE "PHYSICAL" ~1: P is not a clean invariant across regimes — at night the
    //moon's beam lights the ground on top of the dome, at dusk the dome is ALL of it — so 1.5
    //(tried first) put dusk and sunrise darker than midnight, near black. Swept by eye on
    //peaceful-island: 2.5 dark-but-readable at sun -1 deg, 3.5 a believable dusk at -4 deg;
    //3 keeps sunrise (P 2-3) as it was and takes the dusk bulge (6-12) down 1-2 stops.
    //LIVE: ALand.runtime.SkyPhotometry.SKY_MATCH_MAX = 4 (lighter dusks) / 2 (darker).
    //Returns the lowest EV100 the exposure may take (null when there is no captured sky).
    skyMatchFloorEV: function(envScaleY){
      if(!(envScaleY > 0) || !isFinite(envScaleY)) return null;
      var pMax = (typeof P.SKY_MATCH_MAX === 'number' && P.SKY_MATCH_MAX > 0) ? P.SKY_MATCH_MAX : 1.5;
      //exposure = 1 / (Q_LENS * 2^EV) <= pMax / envScaleY
      return Math.log(envScaleY / (Q_LENS * pMax)) / Math.LN2;
    },
    TOA_LUX: TOA_LUX,
    STARLIGHT_LUX: STARLIGHT_LUX,
    FULL_MOON_LUX: FULL_MOON_LUX,

    //Y-weight a per-channel lux triple. Public because every consumer that needs a scalar must
    //use the SAME weighting, or the scalar and the triple quietly describe different skies.
    luma: _luma,

    //Sky illuminance on an up-facing normal, per channel, in lux.
    //
    //Two regimes with a crossfade, because neither one is right on both sides of +10 degrees.
    //The table is rescaled so it MEETS the analytic branch at the handover rather than merely
    //being near it — continuity here is not cosmetic, a step in the sky's illuminance is a step
    //in the exposure, and that reads as the whole world flickering as the sun crosses a line.
    skyLuxRGB: function(altRad, turbidity){
      var SC = ALand.core && ALand.core.SunCycle;
      var deg = altRad * 180 / Math.PI;
      var sinAlt = Math.max(0, Math.sin(altRad));
      var T = SC.transmittance(altRad, turbidity);
      var raw = _diffuseRaw(sinAlt, T);

      //Hue, taken from the same complement-of-transmittance a-land already uses, normalised so
      //it carries colour only — magnitude is decided below.
      var hue = [1 - T[0], 1 - T[1], 1 - T[2]];
      var hs = _luma(hue);
      if(!(hs > 1e-9)) hue = CLEAR_SKY_HUE.slice(), hs = _luma(hue);
      //After sunset: toward the clear-sky blue (see TWILIGHT_HUE_HI). Both normalised to unit luma
      //first, so the blend moves colour only.
      if(deg < TWILIGHT_HUE_HI){
        var tw = Math.min(1, (TWILIGHT_HUE_HI - deg) / (TWILIGHT_HUE_HI - TWILIGHT_HUE_LO));
        tw = tw * tw * (3 - 2 * tw);
        var cs = _luma(CLEAR_SKY_HUE);
        hue = [hue[0] / hs + tw * (CLEAR_SKY_HUE[0] / cs - hue[0] / hs),
               hue[1] / hs + tw * (CLEAR_SKY_HUE[1] / cs - hue[1] / hs),
               hue[2] / hs + tw * (CLEAR_SKY_HUE[2] / cs - hue[2] / hs)];
        hs = _luma(hue);
      }

      var analytic = [raw[0] * FORWARD_SCATTER, raw[1] * FORWARD_SCATTER, raw[2] * FORWARD_SCATTER];

      if(deg >= BLEND_HI) return analytic;

      //Rescale the table so it agrees with the analytic model at the anchor. Done once, at a
      //fixed altitude, so the two curves are commensurate before anything is blended.
      var anchorRad = BLEND_ANCHOR * Math.PI / 180;
      var Ta = SC.transmittance(anchorRad, turbidity);
      var anchorY = _luma(_diffuseRaw(Math.sin(anchorRad), Ta)) * FORWARD_SCATTER;
      var k = anchorY / _twilightLux(BLEND_ANCHOR);

      var tableY = _twilightLux(deg) * k + STARLIGHT_LUX;
      var wantY;
      if(deg <= BLEND_LO){
        wantY = tableY;
      } else {
        //Blend in LOG illuminance — the quantity spans decades, and a linear blend between
        //8,000 lux and 3 lux is 4,000 lux for most of the band, i.e. it ignores the small side.
        var t = (deg - BLEND_LO) / (BLEND_HI - BLEND_LO);
        var sm = t * t * (3 - 2 * t);              //smoothstep: zero slope at both ends
        var aY = Math.max(_luma(analytic), 1e-12);
        wantY = Math.exp(Math.log(Math.max(tableY, 1e-12)) +
                         sm * (Math.log(aY) - Math.log(Math.max(tableY, 1e-12))));
      }

      var scale = wantY / hs;
      return [hue[0] * scale, hue[1] * scale, hue[2] * scale];
    },

    //Direct beam illuminance PERPENDICULAR to the beam, per channel, in lux. Zero below the
    //horizon — a beam that has set delivers nothing, and the sky's own afterglow is already
    //carried by skyLuxRGB's twilight branch.
    sunLuxRGB: function(altRad, turbidity){
      if(altRad <= 0) return [0, 0, 0];
      var SC = ALand.core && ALand.core.SunCycle;
      var T = SC.transmittance(altRad, turbidity);
      //Fade the last degree rather than stepping: the beam is geometrically occluded over the
      //sun's own angular diameter, and a hard edge at exactly 0 puts a visible seam in the
      //shadows at the one moment everyone is looking at them.
      var f = Math.min(1, altRad / 0.0087);
      return [TOA_LUX[0] * T[0] * f, TOA_LUX[1] * T[1] * f, TOA_LUX[2] * T[2] * f];
    },

    //Moon beam illuminance perpendicular to the beam, per channel, in lux.
    //  altRad     — the moon's altitude
    //  phaseRad   — phase angle, 0 = full, PI = new
    moonLuxRGB: function(altRad, phaseRad, turbidity){
      if(altRad <= 0) return [0, 0, 0];
      var SC = ALand.core && ALand.core.SunCycle;
      var T = SC.transmittance(altRad, turbidity);
      var Ty = _luma(T) / _luma([1, 1, 1]);
      var E = FULL_MOON_LUX * _moonPhaseFactor(phaseRad) * Ty;
      return [E * MOON_TINT[0], E * MOON_TINT[1], E * MOON_TINT[2]];
    },

    //Everything, for one sky state. This is the shape a consumer reads, and it deliberately
    //MATCHES the field names a-starry-sky's own getLightingBudget() publishes on its unmerged
    //branches — so the calibration rig, and anything else that learns to read a budget, can take
    //either source without knowing which one it got.
    //
    //  sunAltitude / moonAltitude   radians
    //  moonPhase                    radians, 0 = full, PI = new
    evaluate: function(o){
      o = o || {};
      var turb = _num(o.turbidity, 2);
      var sunAlt = _num(o.sunAltitude, 0);
      var moonAlt = _num(o.moonAltitude, -1);
      var moonPhase = _num(o.moonPhase, Math.PI);

      var sky = P.skyLuxRGB(sunAlt, turb);
      var sun = P.sunLuxRGB(sunAlt, turb);
      var moon = P.moonLuxRGB(moonAlt, moonPhase, turb);

      //Moonlight also scatters. Small, but it is the difference between a full-moon night that
      //reads as moonlit and one that reads as a black screen with a bright disc in it.
      var moonSkyY = _luma(moon) * 0.15 * Math.max(0, Math.sin(moonAlt));
      if(moonSkyY > 0){
        var syY = _luma(sky);
        var kk = (syY > 1e-9) ? (syY + moonSkyY) / syY : 1;
        sky = [sky[0] * kk, sky[1] * kk, sky[2] * kk];
      }

      //WHICH SOURCE IS "THE" DIRECTIONAL LIGHT. One shadow-casting direction is all the CSM
      //fits and all terrain.frag applies, so the two sources cannot both be it. Brighter wins,
      //which is the sun whenever it is up by any margin at all.
      var sunY = _luma(sun), moonY = _luma(moon);
      var isSun = sunY >= moonY;
      var direct = isSun ? sun : moon;
      var directY = isSun ? sunY : moonY;
      var directAlt = isSun ? sunAlt : moonAlt;

      //Global horizontal: the beam's contribution to a FLAT surface (hence the cosine of the
      //zenith angle, i.e. sin of the altitude) plus the sky's, which is already horizontal.
      var cosZ = Math.max(0, Math.sin(directAlt));
      var ghi = directY * cosZ + _luma(sky);

      var L = MID_GREY * ghi / Math.PI;
      //The exported tunables, not the closure's copies — so a live edit actually lands.
      var floorEV = _num(P.EV_FLOOR, EV_FLOOR), ceilEV = _num(P.EV_CEIL, EV_CEIL);
      var refEV = _num(P.NIGHT_REF_EV, NIGHT_REF_EV), adapt = _num(P.NIGHT_ADAPT, NIGHT_ADAPT);
      var metered = (L > 1e-12) ? (Math.log(L * ISO / K_METER) / Math.LN2) : floorEV;
      var ev = metered;
      //Compress the night, keeping the order. Above the reference the meter is believed exactly.
      if(ev < refEV) ev = refEV + (ev - refEV) * adapt;
      ev += _num(o.exposureCompensation, 0);
      if(!isFinite(ev)) ev = floorEV;
      if(ev < floorEV) ev = floorEV;
      if(ev > ceilEV) ev = ceilEV;

      return {
        directLuxRGB: direct,
        directIsSun: isSun,
        sunLuxRGB: sun,
        moonLuxRGB: moon,
        skyLuxRGB: sky,
        globalHorizontalLux: ghi,
        meteredEV100: metered,     //before night compression — the honest reading, for the rig
        ev100: ev,
        exposure: 1 / (Q_LENS * Math.pow(2, ev))
      };
    },

    //Test seams: pure, no sky, no GPU.
    _twilightLux: _twilightLux,
    _moonPhaseFactor: _moonPhaseFactor
  };

  ALand.runtime.SkyPhotometry = P;

})();

if(typeof module !== 'undefined' && module.exports) module.exports = ALand.runtime.SkyPhotometry;
