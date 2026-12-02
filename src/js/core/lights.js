//core/lights — the light data model + photometry for the lighting authoring spine.
//
//Placed lights ride the SAME placement/fold/save path as objects and sound emitters
//(an open payload on a lighting-kind layer), so this file owns only what is light-
//specific: the canonical instance record (normalizeLight), colour temperature,
//physical-unit conversions, authoring presets, and the runtime light budget.
//Pure ES5, no THREE, no DOM — Node-testable like core/acoustics.js.
//
//UNITS ARE PHYSICAL, always. Three r155+ removed the legacy-lights toggle, so
//PointLight/SpotLight `intensity` IS candela at decay 2 and RectAreaLight intensity
//is nits — we store exactly those numbers and hand them to THREE untouched. Lumens
//exist only as display/preset conversions (cdToLumensPoint & co). Decay is NOT
//stored on the record: it is always 2 (physical inverse-square); a decay knob would
//un-physical the bake.
//
//Two lightKinds share the record:
//  'rt' — a real-time three.js light (point/spot/area). Lit live in the editor and
//         at runtime; if `static` is true it ALSO enters the round-2 GI bake as an
//         emitter (baked bounce), staying direct-only at runtime otherwise.
//  'gi' — a GI source: no runtime light at all, only a recorded emitter for the
//         deferred path-traced bake. Sphere/rect/disc shapes emit at the marker;
//         shape 'mesh' TAGS AN ASSET (gi.assetId) — the bake treats every placed
//         instance of that asset as an emissive surface with gi.emissive at
//         gi.emissiveIntensity nits. Markers render in the editor; nothing lights
//         until the bake lands.
//
//Round-2 bake contract this model feeds (reserved in map.json `lighting`, see
//core/schema.js): an SH-L2 probe grid (SoundProbeBake packed-Float32 contract:
//x-fastest index, stride 27 = 9 coeffs × RGB) + per-tile terrain light tiles
//(WaterTileExport pyramid: r=ao, g/b=bent normal XZ, a=sky visibility; missing
//tile = fully open). `static` partitions bake vs runtime; intensity/temperature/
//tint are physical so the bake needs no fudge factors; `bounce` scales a light's
//baked contribution; `condition` lights are skipped by the bake (v1).

ALand.core = ALand.core || {};

ALand.core.lights = {

  //Authoring presets: intensity in candela + colour temperature (+ a flicker style for
  //flames; absent = 'off'). Feeds the leftrail preset dropdown; picking one seeds the
  //intensity/temperature/flicker tool fields.
  PRESETS: [
    {id: 'candle',     label: 'Candle',      cd: 1,    K: 1850, flicker: 'candle'},
    {id: 'torch',      label: 'Torch',       cd: 12,   K: 2100, flicker: 'torch'},
    {id: 'campfire',   label: 'Campfire',    cd: 60,   K: 1900, flicker: 'campfire'},
    {id: 'bulb',       label: 'Bulb',        cd: 100,  K: 2700},
    {id: 'lantern',    label: 'Lantern',     cd: 250,  K: 3200},
    {id: 'streetlamp', label: 'Street lamp', cd: 800,  K: 4000},
    {id: 'floodlight', label: 'Floodlight',  cd: 5000, K: 5600},
    {id: 'moonbeam',   label: 'Moonbeam',    cd: 30,   K: 7500}
  ],

  //Shadow-map quality presets. Bias values tuned for the terrain's scale (metres);
  //normalBias fights acne on the displaced terrain without detaching contact.
  SHADOW_PRESETS: {
    low:  {mapSize: 512,  bias: -0.0005, normalBias: 0.05},
    med:  {mapSize: 1024, bias: -0.0003, normalBias: 0.03},
    high: {mapSize: 2048, bias: -0.0002, normalBias: 0.02}
  },

  //Flame flicker styles — a DIMMING model (see flickerAt). Frequencies follow the
  //buoyant-flame puffing law f ≈ 1.5/√D Hz (D = fire base width, m): small flames pulse
  //fast, big fires slow. Per style:
  //  slow  — air-current drift: {hz, depth}
  //  fast  — the flame's own puffing: {hz, depth}
  //  dip   — sporadic gutters/gusts: one CHANCE per `every` seconds (prob p) of a dip
  //          `depth` deep lasting `dur` s (fast attack, slower recovery)
  //  coolK — kelvin the flame cools by at its deepest dim (colour follows brightness)
  //Depths are starting points to tune by eye, not measurements. Nothing here exceeds
  //~12 Hz: at 60 fps higher bands alias into a beat, and 8–15 Hz is where eyes are most
  //flicker-sensitive, so the fast band stays shallow on small flames.
  FLICKER_STYLES: {
    candle:   {label: 'Candle',   slow: {hz: 0.5,  depth: 0.08}, fast: {hz: 10,  depth: 0.025},
               dip: {every: 12, p: 0.6, depth: 0.40, dur: 0.6}, coolK: 120},
    lantern:  {label: 'Lantern',  slow: {hz: 0.25, depth: 0.04}, fast: {hz: 6,   depth: 0.01},
               dip: {every: 40, p: 0.4, depth: 0.15, dur: 0.8}, coolK: 60},
    torch:    {label: 'Torch',    slow: {hz: 0.7,  depth: 0.10}, fast: {hz: 5.5, depth: 0.20},
               dip: {every: 8,  p: 0.5, depth: 0.30, dur: 0.4}, coolK: 180},
    campfire: {label: 'Campfire', slow: {hz: 0.35, depth: 0.15}, fast: {hz: 2.5, depth: 0.25},
               dip: {every: 10, p: 0.5, depth: 0.40, dur: 1.2}, coolK: 200},
    bonfire:  {label: 'Bonfire',  slow: {hz: 0.2,  depth: 0.15}, fast: {hz: 1.2, depth: 0.35},
               dip: {every: 15, p: 0.5, depth: 0.35, dur: 2.0}, coolK: 200}
  },

  //Default runtime budget. Every change in the VISIBLE light count recompiles every
  //lights:true material (terrain shares one program, but it's still a hitch), so the
  //caps are deliberately modest and pickActiveLights adds hysteresis on top.
  DEFAULT_CAPS: {maxPoint: 8, maxSpot: 4, maxShadows: 2},

  //Idempotent coercion of a placed-light instance to the canonical record. Old saves
  //revive through per-field defaults; unknown fields ride along untouched (additive
  //schema, like normalizePlacement). Shared transform fields (x/z/yMode/yOffset/yAbs/
  //rotationY) match ObjectCompositor.applyXform, so move/rotate/vertical-lift tools
  //work on lights unchanged — dAngle turns rotationY, which IS the spot/area yaw.
  normalizeLight: function(inst){
    var n = inst || {};
    n.id = n.id || ('light-0-' + ((Math.random() * 1e6) | 0));
    n.lightKind = n.lightKind === 'gi' ? 'gi' : 'rt';
    n.kind = (n.kind === 'spot' || n.kind === 'area') ? n.kind : 'point';
    n.x = +n.x || 0; n.z = +n.z || 0;
    n.yMode = n.yMode === 'absolute' ? 'absolute' : 'relative';
    if(n.yOffset == null) n.yOffset = 3;
    n.yOffset = +n.yOffset || 0;
    n.yAbs = +n.yAbs || 0;
    n.rotationY = +n.rotationY || 0;
    //Aim pitch (radians, spot/area): 0 = horizontal, -π/2 = straight down.
    if(n.aimPitch == null) n.aimPitch = -1.0;
    n.aimPitch = +n.aimPitch || 0;
    //Roll (radians): spins a panel light (area / GI rect·disc) about its own normal —
    //the third orientation axis, so a quad emitter can sit at any angle. Spots ignore it
    //(a cone has no roll). Gizmos + the round-2 bake read it; the runtime point-light
    //preview doesn't care.
    if(n.roll == null) n.roll = 0;
    n.roll = +n.roll || 0;
    //Candela (point/spot) or nits (area). 100 cd ≈ a household bulb.
    if(n.intensity == null) n.intensity = 100;
    n.intensity = Math.max(0, +n.intensity || 0);
    //Kelvin, or null = tint is the plain colour (no temperature curve).
    if(n.temperature === undefined) n.temperature = 5200;
    if(n.temperature != null){ n.temperature = Math.min(20000, Math.max(1000, +n.temperature || 5200)); }
    n.tint = (typeof n.tint === 'string' && n.tint) ? n.tint : '#ffffff';
    //Flame flicker (live point/spot only; the bake uses the MEAN, which flickerAt pins to
    //`intensity`). style 'off' | a FLICKER_STYLES key; amount scales every depth (1 =
    //the style as tuned, 0..2); speed scales time (1 = as tuned, 0.25..4).
    var fl = n.flicker = (n.flicker && typeof n.flicker === 'object') ? n.flicker : {};
    fl.style = this.FLICKER_STYLES[fl.style] ? fl.style : 'off';
    fl.amount = fl.amount == null ? 1 : Math.min(2, Math.max(0, +fl.amount || 0));
    fl.speed = fl.speed == null ? 1 : Math.min(4, Math.max(0.25, +fl.speed || 1));
    //Metres; 0 = unbounded (THREE `distance` semantics).
    if(n.range == null) n.range = 40;
    n.range = Math.max(0, +n.range || 0);
    n.spot = n.spot || {};
    if(n.spot.angleDeg == null) n.spot.angleDeg = 45;
    n.spot.angleDeg = Math.min(90, Math.max(1, +n.spot.angleDeg || 45));
    if(n.spot.penumbra == null) n.spot.penumbra = 0.3;
    n.spot.penumbra = Math.min(1, Math.max(0, +n.spot.penumbra || 0));
    if(n.spot.cookieId === undefined) n.spot.cookieId = null;
    n.area = n.area || {};
    n.area.shape = n.area.shape === 'disc' ? 'disc' : 'rect';
    if(n.area.width == null) n.area.width = 2;
    if(n.area.height == null) n.area.height = 1;
    n.area.width = Math.max(0.01, +n.area.width || 0.01);
    n.area.height = Math.max(0.01, +n.area.height || 0.01);
    //castShadow means DIFFERENT things either side of the bake, and the light's kind is
    //what decides which. For point/spot it buys a real-time shadow map — costly, so it is
    //off unless asked for. A PANEL (area / GI) can never have one: three's LTC integral has
    //no visibility term, so the live RectAreaLight ignores this flag entirely. The only
    //place a panel's shadow can exist is the bake's traced penumbra — which is the whole
    //reason to bake a panel — so there it defaults ON, and turning it off is the author
    //saying "a soft unshadowed pool is what I want, and I want it cheap".
    if(n.castShadow == null) n.castShadow = (n.kind === 'area' || n.lightKind === 'gi');
    n.castShadow = !!n.castShadow;
    n.shadowPreset = this.SHADOW_PRESETS[n.shadowPreset] ? n.shadowPreset : 'med';
    //Bake hint: static lights enter the round-2 probe bake; dynamic stay direct-only.
    if(n.static == null) n.static = true;
    n.static = !!n.static;
    //keepLive — AREA lights only. A static area light is normally BAKED and its live
    //RectAreaLight dropped, because three.js cannot shadow one (the LTC integral has no
    //visibility term), so leaving it lit would push light straight through hills AND
    //double-count what the bake already stored. keepLive opts back in: the RectAreaLight
    //stays in the scene for its LTC specular sheen, and LightBake excludes it entirely.
    //You get the highlight, you keep the leak — an author's trade, made per light.
    if(n.keepLive == null) n.keepLive = false;
    n.keepLive = !!n.keepLive;
    //GI multiplier recorded for the bake (1 = physical energy conservation).
    if(n.bounce == null) n.bounce = 1;
    n.bounce = Math.max(0, +n.bounce || 0);
    //attach: {layerId, instanceId, px, py, pz, prot, ly, y0} parents the light to a placed
    //object instance (resolved at render/bake time through the objects fold — see
    //resolveAttached). condition rides verbatim.
    if(n.attach === undefined) n.attach = null;
    if(n.lightKind === 'gi'){
      n.gi = n.gi || {};
      var sh = n.gi.shape;
      n.gi.shape = (sh === 'rect' || sh === 'disc' || sh === 'mesh') ? sh : 'sphere';
      if(n.gi.assetId === undefined) n.gi.assetId = null;
      //Sphere-source radius in metres (the Scale tool's "natural size" for a GI sphere;
      //rect/disc scale area.width/height, mesh scales its tagged object instances).
      if(n.gi.radius == null) n.gi.radius = 1;
      n.gi.radius = Math.max(0.01, +n.gi.radius || 0.01);
      n.gi.emissive = (typeof n.gi.emissive === 'string' && n.gi.emissive) ? n.gi.emissive : '#ffffff';
      if(n.gi.emissiveIntensity == null) n.gi.emissiveIntensity = 100; //nits
      n.gi.emissiveIntensity = Math.max(0, +n.gi.emissiveIntensity || 0);
    }
    return n;
  },

  //--- which world does this light live in? --------------------------------------
  //
  //THE ONE RULE: a light is in EXACTLY ONE world — baked or real-time — never both,
  //never neither. The one exception is deliberate and is not a violation: a static
  //point/spot is in BOTH, because the two halves of it are disjoint. Its DIRECT light
  //is a real shadow-mapped THREE light at runtime; only its indirect BOUNCE is baked.
  //Nothing is counted twice.
  //
  //This used to live in four places — LightInstancer's _bakedAway, LightBake's
  //_buildEmitters, and two census/count mirrors in the editor bridge — each a private
  //re-derivation of the same booleans, and two of them carried comments pointing here
  //saying "mirrors LightBake's own rules". An invariant guarded by four copies of one
  //boolean is a bug waiting for a fifth, so it is one function now and everybody calls it.
  //
  //Roles:
  //  'skip'   — never rendered, never baked. Conditional lights (v1 does not evaluate
  //             conditions), and anything malformed.
  //  'live'   — real-time only. Dynamic lights (they move; a bake cannot follow), and
  //             area lights whose author set keepLive.
  //  'baked'  — bake only, dropped from the live scene. Static area panels and every GI
  //             source: three.js has no visibility term in its LTC area integral, so it
  //             can never shadow one — leaving it lit would push light through hills AND
  //             double what the bake already stored.
  //  'both'   — static point/spot. Live direct (shadow-mapped) + baked bounce.
  //
  //`reason` is human copy for the bake census; it is the ONLY place that text lives.
  bakeRole: function(inst){
    if(!inst) return {role: 'skip', reason: 'no light record'};
    if(inst.condition) return {role: 'skip', reason: 'conditional (v1 skips these)'};
    //A GI source is an emitter, not a lamp — it never instantiates a live light at all.
    if(inst.lightKind === 'gi') return {role: 'baked', reason: 'GI source — bake-only by nature'};
    if(!inst.static) return {role: 'live', reason: 'DYNAMIC — real-time only, never baked'};
    if(inst.kind === 'area'){
      return inst.keepLive
        ? {role: 'live',  reason: 'keepLive — stays a live RectAreaLight, excluded from the bake'}
        : {role: 'baked', reason: 'static area panel — baked with traced shadows, dropped from the live scene'};
    }
    return {role: 'both', reason: 'static ' + (inst.kind || 'point') + ' — live direct + baked bounce'};
  },

  //Would the bake take this light OVER, so the live scene must not also light it?
  //`bakeActive` is the caller's own state (no bake loaded ⇒ nothing is taken over yet),
  //which is why this is not derivable from the light record alone.
  bakedAway: function(inst, bakeActive){
    return !!bakeActive && this.bakeRole(inst).role === 'baked';
  },

  //Does this light contribute an emitter to the bake (direct, bounce, or both)?
  entersBake: function(inst){
    var r = this.bakeRole(inst).role;
    return r === 'baked' || r === 'both';
  },

  //Colour temperature → the Tanner-Helland fit, as the fit itself is defined: sRGB
  //DISPLAY values in [0,1], brightest channel = 1 (good 1000–20000K). Display only —
  //never hand this to a THREE light (see kelvinToRGB).
  kelvinToSRGB: function(k){
    k = Math.min(20000, Math.max(1000, +k || 6500)) / 100;
    var r, g, b;
    if(k <= 66){ r = 255; }
    else { r = 329.698727446 * Math.pow(k - 60, -0.1332047592); }
    if(k <= 66){ g = 99.4708025861 * Math.log(k) - 161.1195681661; }
    else { g = 288.1221695283 * Math.pow(k - 60, -0.0755148492); }
    if(k >= 66){ b = 255; }
    else if(k <= 19){ b = 0; }
    else { b = 138.5177312231 * Math.log(k - 10) - 305.0447927307; }
    return [_alLightsClamp01(r / 255), _alLightsClamp01(g / 255), _alLightsClamp01(b / 255)];
  },

  //Colour temperature → LINEAR Rec.709 RGB normalised to LUMINANCE 1 (Y = 1). This is
  //what makes `intensity` honest: THREE emits intensity × colour, so with Y = 1 a 100 cd
  //light is 100 cd at 2000K just as at 6600K. Before this, colour was sRGB-encoded with
  //max channel = 1, so a 2000K light emitted ~60% of its candela (and was desaturated
  //because three read the sRGB numbers as linear). Channels may exceed 1 for warm
  //temperatures (r ≈ 2.6 at 2000K) — fine for light colour and for the bake.
  kelvinToRGB: function(k){
    var c = this.kelvinToSRGB(k);
    var r = _alLightsSrgbToLinear(c[0]), g = _alLightsSrgbToLinear(c[1]), b = _alLightsSrgbToLinear(c[2]);
    var Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return Y > 0 ? [r / Y, g / Y, b / Y] : [1, 1, 1];
  },

  //'#rrggbb' (sRGB, as every colour picker speaks) → LINEAR [r,g,b] in [0,1].
  hexToLinearRGB: function(hex){
    var c = _alLightsHexToRGB(hex);
    return [_alLightsSrgbToLinear(c[0]), _alLightsSrgbToLinear(c[1]), _alLightsSrgbToLinear(c[2])];
  },

  //Resolved instance colour, LINEAR, for THREE lights and the bake = temperature curve
  //(Y = 1) × tint. The tint is a GEL: a filter absorbs, so a coloured tint dims the light
  //by its own luminance (white tint = no change). temperature null → the plain tint.
  resolveColor: function(inst){
    var tint = this.hexToLinearRGB((inst && inst.tint) || '#ffffff');
    if(!inst || inst.temperature == null) return tint;
    var kt = this.kelvinToRGB(inst.temperature);
    return [kt[0] * tint[0], kt[1] * tint[1], kt[2] * tint[2]];
  },

  //Same hue as resolveColor, but max channel = 1 — for markers/swatches, which want the
  //light's colour, not its HDR energy. Still LINEAR (THREE.Color(r,g,b) takes linear).
  resolveDisplayColor: function(inst){
    var c = this.resolveColor(inst), m = Math.max(c[0], c[1], c[2]);
    return m > 0 ? [c[0] / m, c[1] / m, c[2] / m] : [0, 0, 0];
  },

  //--- flame flicker ---------------------------------------------------------------
  //
  //flickerAt(inst, tSec) → {gain, dK}: multiply the light's intensity by `gain` and
  //shift its temperature by `dK` (≤ 0) at time tSec. Returns null when it doesn't flicker.
  //
  //It is DIMMING, not pulsing: each band is smooth noise n ∈ [0,1] that dims by
  //depth·n², so the flame sits near full most of the time and dips now and then (plain
  //symmetric noise reads as a throb, not a flame). Bands multiply. Then the whole thing is
  //divided by its own long-run mean, so the AVERAGE output is exactly `intensity` — the
  //number the author set and the number the bake used. Peaks therefore run slightly over.
  //
  //Pure and stateless: the same (id, t) gives the same value on every client and every
  //frame, and lights are de-synced by hashing their id into a time offset + noise seed,
  //so a row of torches never pulses in step.
  flickerAt: function(inst, t){
    var fl = inst && inst.flicker, S = fl && this.FLICKER_STYLES[fl.style];
    if(!S || !(fl.amount > 0)) return null;
    var seed = _alLightsHashStr(inst.id || '');
    var raw = _alLightsFlickerRaw(S, fl.amount, seed, (+t || 0) * (fl.speed || 1));
    var mean = this._flickerMean(fl.style, fl.amount);
    var span = 1 - this._flickerFloor(S, fl.amount);   //deepest possible dim
    return {gain: raw / mean, dK: span > 0 ? -S.coolK * Math.min(1, fl.amount) * (1 - raw) / span : 0};
  },

  //Long-run mean of the raw flicker for a style × amount, measured once (memoised) over
  //an hour of fixed-seed samples. Speed doesn't change it (it only rescales time).
  _flickerMeans: {},
  _flickerMean: function(style, amount){
    var key = style + '|' + amount.toFixed(3), m = this._flickerMeans[key];
    if(m) return m;
    var S = this.FLICKER_STYLES[style], sum = 0, N = 0;
    for(var k = 0; k < 4; k++){                       //4 seeds × 900 s @ 20 Hz
      for(var t = 0; t < 900; t += 0.05){ sum += _alLightsFlickerRaw(S, amount, 0x9e3779b9 * (k + 1), t); N++; }
    }
    return (this._flickerMeans[key] = Math.max(0.05, sum / N));
  },
  _flickerFloor: function(S, a){
    return Math.max(0, 1 - a * S.slow.depth) * Math.max(0, 1 - a * S.fast.depth) * Math.max(0, 1 - a * S.dip.depth);
  },

  //Spot/area aim direction from the shared transform fields: rotationY is the yaw
  //(the SAME field the rotate tool turns via applyXform dAngle), aimPitch the
  //elevation (0 = horizontal, -π/2 = straight down). Yaw 0 faces +Z, positive yaw
  //turns toward +X. Returns a unit [x,y,z]. Gizmos and instancer both draw from
  //this, so the cone you see IS the cone that lights.
  aimDir: function(inst){
    var yaw = (inst && inst.rotationY) || 0, pitch = (inst && inst.aimPitch) || 0;
    var cp = Math.cos(pitch);
    return [Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp];
  },

  //--- attach: a light riding a placed object ----------------------------------------
  //THE contract for where an attached light is. Every reader (LightInstancer, LightGizmos,
  //the editor's bake gather and pick) goes through resolveAttached, so the marker you see,
  //the light that shines and the light that bakes are one light.
  //
  //attach = {layerId, instanceId, px, py, pz, prot, ly, y0}: the PARENT's pose when the
  //light was attached (px/py/pz world, prot = its rotationY), the light's height above the
  //parent's anchor then (ly), and the light's own height field then (y0 — yOffset, or yAbs
  //for an absolute light). The light keeps its own x/z/rotationY in that attach-time frame,
  //so attaching never moves it, and the parent's motion since is applied on top: translate,
  //turn about the parent's anchor (three.js yaw sense, the same as aimDir), lift. A vertical
  //drag of the light (yOffset/yAbs changing) still lifts it, via the y0 difference.
  //An attach without px (saved before 2026-11-30) keeps the old meaning: the light sits on
  //the parent's anchor, lifted by its own yOffset.
  _yField: function(inst){
    return (inst && inst.yMode === 'absolute') ? (+inst.yAbs || 0) : (+inst.yOffset || 0);
  },
  //parent = {x, y, z, rotY} (world, live); lightY = the light's world Y right now.
  attachRecord: function(layerId, instanceId, parent, inst, lightY){
    return { layerId: layerId, instanceId: instanceId,
             px: +parent.x || 0, py: +parent.y || 0, pz: +parent.z || 0, prot: +parent.rotY || 0,
             ly: (+lightY || 0) - (+parent.y || 0), y0: this._yField(inst) };
  },
  //→ {x, y, z, dYaw} for an attached light given its parent's LIVE pose, or null when the
  //light is not attached or the parent is gone (callers fall back to the light's own spot).
  resolveAttached: function(inst, parent){
    var a = inst && inst.attach;
    if(!a || !parent) return null;
    if(a.px == null){
      return { x: parent.x, y: (parent.y || 0) + (+inst.yOffset || 0), z: parent.z, dYaw: 0 };
    }
    var lx = (+inst.x || 0) - a.px, lz = (+inst.z || 0) - a.pz;
    var dYaw = (+parent.rotY || 0) - (a.prot || 0);
    var c = Math.cos(dYaw), s = Math.sin(dYaw);
    return {
      x: parent.x + lx * c + lz * s,
      z: parent.z - lx * s + lz * c,
      y: (parent.y || 0) + (a.ly || 0) + (this._yField(inst) - (a.y0 || 0)),
      dYaw: dYaw
    };
  },

  //Orthonormal basis for a PANEL light (area / GI rect / GI disc): `fwd` is the
  //emitting direction (aimDir), `right`/`up` span the panel, and `roll` spins them
  //about fwd so a panel can sit at any angle. THE contract for panel orientation —
  //the gizmo outline, the aim handle, and the real THREE.RectAreaLight basis are all
  //built from this one function, so what you draw is exactly what emits. Degenerate
  //case (fwd near vertical) picks a different up-reference to keep the cross product
  //well-conditioned.
  //
  //Note the handedness: right × up === fwd, so [right, up, fwd] is a PROPER (det +1)
  //triple. That matters — see panelQuat, where getting it wrong lit the wrong wall.
  panelBasis: function(inst){
    var fwd = this.aimDir(inst), roll = (inst && inst.roll) || 0;
    var upRef = Math.abs(fwd[1]) > 0.94 ? [1, 0, 0] : [0, 1, 0];
    var rx = upRef[1] * fwd[2] - upRef[2] * fwd[1],
        ry = upRef[2] * fwd[0] - upRef[0] * fwd[2],
        rz = upRef[0] * fwd[1] - upRef[1] * fwd[0];
    var rl = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    var right = [rx, ry, rz];
    var up = [fwd[1] * rz - fwd[2] * ry, fwd[2] * rx - fwd[0] * rz, fwd[0] * ry - fwd[1] * rx];
    if(roll){
      var cr = Math.cos(roll), sr = Math.sin(roll);
      var r2 = [right[0] * cr + up[0] * sr, right[1] * cr + up[1] * sr, right[2] * cr + up[2] * sr];
      var u2 = [up[0] * cr - right[0] * sr, up[1] * cr - right[1] * sr, up[2] * cr - right[2] * sr];
      right = r2; up = u2;
    }
    return { right: right, up: up, fwd: fwd };
  },

  //The THREE rotation for a panel light, as [x, y, z, w]. THE bridge from panelBasis to
  //the live RectAreaLight — and the one place this contract is easy to get subtly, badly
  //wrong, so it lives here in pure JS where a test can hold it to account.
  //
  //RectAreaLight is single-sided along its LOCAL -Z: three's LTC_Evaluate derives
  //lightNormal = cross(corner1-corner0, corner3-corner0) = -Z_local and returns 0 for
  //anything on the far side. So the rotation must put local -Z on `fwd`.
  //
  //THE TRAP: a rotation with Z = -fwd forces X × Y = Z = -fwd. But panelBasis hands back
  //right × up = +fwd, so the columns [right, up, -fwd] have det = -1 — a REFLECTION, not a
  //rotation. Feed that to setFromRotationMatrix (which is documented to assume a pure
  //rotation) and it silently returns a garbage quaternion: at yaw 0 the panel emitted at
  //exactly -fwd, lighting the wall opposite the one the gizmo pointed at.
  //
  //Exactly one of right/up must therefore flip. A rect (and an ellipse) is symmetric in
  //both axes, so the four emitting corners are the same set either way — we flip `right`
  //and keep `up` pointing up, so a rolled panel still reads the way it's drawn.
  panelQuat: function(inst){
    var b = this.panelBasis(inst);
    var r = b.right, u = b.up, f = b.fwd;
    //Columns of a proper rotation: X = -right, Y = up, Z = -fwd  →  (-right) × up = -fwd. ✓
    var m00 = -r[0], m01 = u[0], m02 = -f[0],
        m10 = -r[1], m11 = u[1], m12 = -f[1],
        m20 = -r[2], m21 = u[2], m22 = -f[2];
    //Shepperd's method: take the square root off the largest diagonal term, so the divisor
    //is never near zero (the naive trace-only form blows up at 180° rotations).
    var tr = m00 + m11 + m22, s, q = [0, 0, 0, 1];
    if(tr > 0){
      s = 0.5 / Math.sqrt(tr + 1);
      q[3] = 0.25 / s; q[0] = (m21 - m12) * s; q[1] = (m02 - m20) * s; q[2] = (m10 - m01) * s;
    } else if(m00 > m11 && m00 > m22){
      s = 2 * Math.sqrt(1 + m00 - m11 - m22);
      q[3] = (m21 - m12) / s; q[0] = 0.25 * s; q[1] = (m01 + m10) / s; q[2] = (m02 + m20) / s;
    } else if(m11 > m22){
      s = 2 * Math.sqrt(1 + m11 - m00 - m22);
      q[3] = (m02 - m20) / s; q[0] = (m01 + m10) / s; q[1] = 0.25 * s; q[2] = (m12 + m21) / s;
    } else {
      s = 2 * Math.sqrt(1 + m22 - m00 - m11);
      q[3] = (m10 - m01) / s; q[0] = (m02 + m20) / s; q[1] = (m12 + m21) / s; q[2] = 0.25 * s;
    }
    return q;
  },

  //--- photometry conversions (UI display + presets only; THREE takes cd/nits raw) ---
  //Isotropic point: candela over the full sphere.
  cdToLumensPoint: function(cd){ return (+cd || 0) * 4 * Math.PI; },
  lumensToCdPoint: function(lm){ return (+lm || 0) / (4 * Math.PI); },
  //Spot: candela over the cone's solid angle 2π(1−cos(θ/2)), θ = full angle in degrees.
  cdToLumensSpot: function(cd, angleDeg){
    var half = (Math.min(90, Math.max(1, +angleDeg || 45)) * Math.PI / 180) / 2;
    return (+cd || 0) * 2 * Math.PI * (1 - Math.cos(half));
  },
  lumensToCdSpot: function(lm, angleDeg){
    var half = (Math.min(90, Math.max(1, +angleDeg || 45)) * Math.PI / 180) / 2;
    var sr = 2 * Math.PI * (1 - Math.cos(half));
    return sr > 0 ? (+lm || 0) / sr : 0;
  },
  //Area→point FALLBACK approximation: a Lambertian panel of `nits` and areaM2 emits
  //π·nits·area lumens; the stand-in isotropic point spreads that over 4π sr. Area
  //lights are REAL THREE.RectAreaLights now (LTC) — this is only the degraded path
  //for when the vendored LTC textures (src/js/vendor/rect-area-lights.js) are absent,
  //without which every RectAreaLight would render black.
  nitsToCdApprox: function(nits, areaM2){
    return ((+nits || 0) * Math.PI * Math.max(0, +areaM2 || 0)) / (4 * Math.PI);
  },

  //--- baked SH probes ----------------------------------------------------------
  //LightBake stores RADIANCE as SH-L2 (9 coeffs × RGB, interleaved r,g,b per coeff —
  //27 floats, the map.json `lighting.probes` contract). Consumers want IRRADIANCE on a
  //normal, which is the radiance convolved with the clamped-cosine lobe: Ramamoorthi &
  //Hanrahan showed that lobe is almost entirely captured by three per-band scalars,
  //  A0 = π, A1 = 2π/3, A2 = π/4,
  //so evaluating a probe is 9 multiply-adds, not an integral. Divide by π at the surface
  //to get the Lambertian response (BRDF_Lambert), exactly as the terrain shader does with
  //ambientLightColor.
  SH_A: [3.141593, 2.094395, 2.094395, 2.094395, 0.785398, 0.785398, 0.785398, 0.785398, 0.785398],

  //Floats per probe in the L2 radiance file (9 coeffs × RGB). The wire format.
  PROBE_STRIDE_L2: 27,

  //Irradiance [r,g,b] (lx) at normal (nx,ny,nz) from one probe. `sh` is a 27-float view
  //(Float32Array or plain array) at `off`, so callers can index straight into the packed
  //probe buffer without slicing.
  shIrradiance: function(sh, off, nx, ny, nz){
    off = off | 0;
    var A = this.SH_A;
    //Same basis/ordering as LightBake._shBasis.
    var Y = [
      0.282095,
      0.488603 * ny,
      0.488603 * nz,
      0.488603 * nx,
      1.092548 * nx * ny,
      1.092548 * ny * nz,
      0.315392 * (3 * nz * nz - 1),
      1.092548 * nx * nz,
      0.546274 * (nx * nx - ny * ny)
    ];
    var r = 0, g = 0, b = 0;
    for(var c = 0; c < 9; c++){
      var k = A[c] * Y[c];
      r += sh[off + c * 3] * k;
      g += sh[off + c * 3 + 1] * k;
      b += sh[off + c * 3 + 2] * k;
    }
    return [r > 0 ? r : 0, g > 0 ? g : 0, b > 0 ? b : 0];   //ringing can dip negative; clamp
  },

  //--- the probe grid's VERTICAL layout ------------------------------------------
  //Two layouts, named by the volume's `layout`:
  //  'box'     — the original: ny layers evenly spaced over bounds.min.y..max.y. Every layer
  //              is a flat sheet across the whole world, so on real relief most of them are
  //              buried under the hills or hang in empty air above the valleys, and an object
  //              standing on the ground interpolates between probes tens of metres apart.
  //  'terrain' — layers FOLLOW THE GROUND (2026-10-06). Column (ix,iz) has a base height
  //              `base[ix + nx*iz]` (the terrain under it) and layer iy sits at
  //                  base + first + h0·(ratio^iy − 1)
  //              — a geometric ladder, dense where objects stand (1 m, ~2 m, ~4 m, …) and
  //              sparse up high. The inverse is closed-form, so the shader needs no table.
  //A volume with no `layout` is 'box' (every file written before the terrain layout).
  probeLayerHeight: function(iy, L){
    return L.first + L.h0 * (Math.pow(L.ratio, iy) - 1);
  },
  //Fractional layer index for a height ABOVE THE COLUMN BASE, clamped to [0, ny-1]. The
  //exact inverse of probeLayerHeight; ObjectMaterial's alandProbeLayerF is the same line.
  probeLayerF: function(h, L, ny){
    var f = Math.log(Math.max(h - L.first, 0) / L.h0 + 1) / Math.log(L.ratio);
    return f < 0 ? 0 : (f > ny - 1 ? ny - 1 : f);
  },
  //The ladder for ny layers from `first` metres to `top` metres above the ground.
  probeLadder: function(ny, first, top, ratio){
    ny = Math.max(2, ny | 0); ratio = Math.max(1.01, +ratio || 1.6);
    return {first: +first, h0: (top - first) / (Math.pow(ratio, ny - 1) - 1), ratio: ratio};
  },

  //Bilinear column base at fractional grid coords (fx, fz) — the same filter the GPU's
  //hardware bilinear gives the base layer of the atlas.
  _probeBase: function(vol, fx, fz){
    var d = vol.dims, B = vol.base;
    var x0 = fx | 0, z0 = fz | 0, x1 = Math.min(d.nx - 1, x0 + 1), z1 = Math.min(d.nz - 1, z0 + 1);
    var tx = fx - x0, tz = fz - z0;
    return (B[x0 + d.nx * z0] * (1 - tx) + B[x1 + d.nx * z0] * tx) * (1 - tz) +
           (B[x0 + d.nx * z1] * (1 - tx) + B[x1 + d.nx * z1] * tx) * tz;
  },

  //Trilinear probe fetch at a world point → irradiance [r,g,b] on a normal. `vol` is a
  //probe volume {bounds, dims, layout?, layers?, base?} carrying EITHER `probes` (L2
  //radiance, 27 floats a probe — a live bake) OR `packed` (shPackL1's 12 floats a probe,
  //the cosine lobe already folded in — what a build ships). Out-of-bounds clamps to the edge.
  sampleProbes: function(vol, x, y, z, nx, ny, nz){
    if(!vol || !(vol.probes || vol.packed) || !vol.dims) return [0, 0, 0];
    var d = vol.dims, bmin = vol.bounds.min, bmax = vol.bounds.max;
    var fx = (x - bmin.x) / Math.max(1e-6, bmax.x - bmin.x) * (d.nx - 1);
    var fz = (z - bmin.z) / Math.max(1e-6, bmax.z - bmin.z) * (d.nz - 1);
    fx = Math.min(d.nx - 1, Math.max(0, fx));
    fz = Math.min(d.nz - 1, Math.max(0, fz));
    var fy;
    if(vol.layout === 'terrain') fy = this.probeLayerF(y - this._probeBase(vol, fx, fz), vol.layers, d.ny);
    else {
      fy = (y - bmin.y) / Math.max(1e-6, bmax.y - bmin.y) * (d.ny - 1);
      fy = Math.min(d.ny - 1, Math.max(0, fy));
    }
    var x0 = fx | 0, y0 = fy | 0, z0 = fz | 0;
    var x1 = Math.min(d.nx - 1, x0 + 1), y1 = Math.min(d.ny - 1, y0 + 1), z1 = Math.min(d.nz - 1, z0 + 1);
    var tx = fx - x0, ty = fy - y0, tz = fz - z0;
    var out = [0, 0, 0];
    //L1 is linear in its coefficients, so trilerping the evaluations equals evaluating the
    //trilerped coefficients — which is what the GPU does. The final clamp stays outside.
    var L1 = !vol.probes;
    for(var c = 0; c < 8; c++){
      var ux = (c & 1) ? x1 : x0, uy = (c & 2) ? y1 : y0, uz = (c & 4) ? z1 : z0;
      var wgt = ((c & 1) ? tx : 1 - tx) * ((c & 2) ? ty : 1 - ty) * ((c & 4) ? tz : 1 - tz);
      if(wgt <= 0) continue;
      var idx = ux + d.nx * (uy + d.ny * uz);
      var e = L1 ? this.shL1Eval(vol.packed, idx * 12, nx, ny, nz, true)
                 : this.shIrradiance(vol.probes, idx * 27, nx, ny, nz);
      out[0] += e[0] * wgt; out[1] += e[1] * wgt; out[2] += e[2] * wgt;
    }
    if(L1){ out[0] = Math.max(0, out[0]); out[1] = Math.max(0, out[1]); out[2] = Math.max(0, out[2]); }
    return out;
  },

  //Evaluate one shPackL1-packed probe at `off` in a packed buffer: E = c0 + c·N per channel
  //(the GPU's dot(sh, vec4(N,1))). `raw` skips the clamp, for callers that interpolate
  //before clamping. evalL1 below is the single-probe, clamped form.
  shL1Eval: function(p, off, nx, ny, nz, raw){
    var r = p[off] * nx + p[off + 1] * ny + p[off + 2] * nz + p[off + 3];
    var g = p[off + 4] * nx + p[off + 5] * ny + p[off + 6] * nz + p[off + 7];
    var b = p[off + 8] * nx + p[off + 9] * ny + p[off + 10] * nz + p[off + 11];
    return raw ? [r, g, b] : [Math.max(0, r), Math.max(0, g), Math.max(0, b)];
  },

  //IEEE half → float, for the shipped probe file (Node-pure; three's DataUtils is not
  //available here). Handles subnormals, inf and NaN.
  halfToFloat: function(h){
    var s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    if(e === 0) return s * m * 5.960464477539063e-8;          //2^-24
    if(e === 31) return m ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + m / 1024);
  },
  //float → IEEE half, round-to-nearest-even. Mirror of halfToFloat so the editor's save and
  //Node tests share one encoder.
  //
  //⚠ CLAMPED TO ±65504, LIKE three's toHalfFloat — and it has to be the same contract or the
  //editor and the build disagree about a bright probe. The live bake reaches the GPU through
  //three (clamped); the shipped file came through here, which used to write anything past
  //65504 as +Infinity. A probe beside a strong lamp then looked right in the editor and, after
  //Compile Land, turned nearby objects WHITE (infinite irradiance) and BLACK wherever the
  //trilinear blend weighted it by zero (Inf × 0 = NaN). NaN still encodes as NaN here; the
  //probe writer (encodeProbeFile) scrubs it before it gets this far.
  floatToHalf: (function(){
    var f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
    return function(v){
      if(v > 65504) v = 65504; else if(v < -65504) v = -65504;
      f32[0] = v;
      var x = u32[0], sign = (x >>> 16) & 0x8000, e = (x >>> 23) & 0xff, m = x & 0x7fffff;
      if(e === 0xff) return sign | 0x7c00 | (m ? 0x200 : 0);
      var he = e - 127 + 15;
      if(he >= 31) return sign | 0x7c00;
      if(he <= 0){
        if(he < -10) return sign;
        m |= 0x800000;
        var shift = 14 - he, hm = m >>> shift, rem = m & ((1 << shift) - 1), half = 1 << (shift - 1);
        if(rem > half || (rem === half && (hm & 1))) hm++;
        return sign | hm;
      }
      var hm2 = m >>> 13, rem2 = m & 0x1fff;
      var out = sign | (he << 10) | hm2;
      if(rem2 > 0x1000 || (rem2 === 0x1000 && (hm2 & 1))) out++;
      return out;
    };
  })(),

  //--- the shipped probe FILE (lighting-probes.bin) --------------------------------
  //Since 2026-10-06 a build ships what the GPU samples and nothing more: shPackL1's 12
  //values a probe as IEEE half floats (24 B, against the old L2 float32's 108 B), then — for
  //the terrain layout — each column's ground height as float32 (heights need the precision;
  //there are only nx·nz of them). The manifest (map.json lighting.probes) describes it:
  //  {fields:'sh-l1-packed-rgb', dtype:'float16', stride:12, layout, layers, baseOffset}
  //A file with fields 'sh-l2-rgb' is the old format and still decodes (as `probes`).
  //One encoder and one decoder, here, so the editor's save and the runtime's reader cannot
  //disagree about a byte.
  encodeProbeFile: function(vol){
    var d = vol.dims, N = d.nx * d.ny * d.nz, packed = new Float32Array(12);
    var terrain = vol.layout === 'terrain' && vol.base;
    var shBytes = N * 12 * 2, baseOffset = (shBytes + 3) & ~3;
    var buf = new ArrayBuffer(baseOffset + (terrain ? d.nx * d.nz * 4 : 0));
    var u16 = new Uint16Array(buf, 0, N * 12);
    for(var i = 0; i < N; i++){
      this.shPackL1(vol.probes, i * this.PROBE_STRIDE_L2, packed);
      //A non-finite coefficient is one bad probe; written as NaN it is a black smear across
      //every object within a probe cell of it. 0 is the honest stand-in: no bounce.
      for(var c = 0; c < 12; c++){
        var pv = packed[c];
        u16[i * 12 + c] = this.floatToHalf(pv === pv ? pv : 0);
      }
    }
    if(terrain) new Float32Array(buf, baseOffset, d.nx * d.nz).set(vol.base);
    var manifest = {
      bounds: vol.bounds, dims: d, stride: 12,
      fields: 'sh-l1-packed-rgb', dtype: 'float16', endian: 'little', order: 'x-fastest,y,z',
      layout: terrain ? 'terrain' : 'box'
    };
    if(terrain){ manifest.layers = vol.layers; manifest.baseOffset = baseOffset; manifest.baseDtype = 'float32'; }
    return {bytes: new Uint8Array(buf), manifest: manifest};
  },
  //ArrayBuffer + manifest → a probe volume ObjectMaterial.setProbeVolume and sampleProbes
  //both take. Returns null (with a reason in .error on the thrown path) on any mismatch —
  //sampling a misdescribed grid is the worst failure, plausible-looking garbage.
  decodeProbeFile: function(buf, cfg){
    var d = cfg.dims || {}, N = (d.nx | 0) * (d.ny | 0) * (d.nz | 0);
    var vol = {dims: d, bounds: cfg.bounds, layout: cfg.layout || 'box'};
    if(cfg.fields === 'sh-l1-packed-rgb'){
      if(cfg.dtype !== 'float16' || (cfg.stride | 0) !== 12) throw new Error('unsupported probe encoding ' + cfg.dtype + '/' + cfg.stride);
      if(buf.byteLength < N * 24) throw new Error('probe file has ' + buf.byteLength + ' B, manifest needs ' + N * 24);
      var u16 = new Uint16Array(buf, 0, N * 12), f = new Float32Array(N * 12);
      for(var i = 0; i < f.length; i++) f[i] = this.halfToFloat(u16[i]);
      vol.packedHalf = u16; vol.packed = f; vol.stride = 12;
    } else {
      var p = new Float32Array(buf), stride = cfg.stride || 27;
      if(N && p.length !== N * stride) throw new Error('probe file has ' + p.length + ' floats, manifest describes ' + N * stride);
      vol.probes = p; vol.stride = stride;
    }
    if(vol.layout === 'terrain'){
      var off = cfg.baseOffset | 0, nb = (d.nx | 0) * (d.nz | 0);
      if(!cfg.layers || off + nb * 4 > buf.byteLength) throw new Error('terrain probe layout without its column bases');
      vol.base = new Float32Array(buf.slice(off, off + nb * 4));
      vol.layers = cfg.layers;
    }
    return vol;
  },

  //--- SH-L1 packing for the GPU probe volume ------------------------------------
  //The probe file stores L2 RADIANCE (27 floats). The GPU wants something it can fetch
  //and evaluate in a few instructions, per fragment, for every object in the world — so
  //we hand it L1 with the cosine-lobe convolution ALREADY FOLDED IN. Then a fragment's
  //whole indirect-diffuse evaluation is:
  //
  //    E(N) = c0 + c·N            (one dot product, per channel)
  //
  //Dropping L2 costs the sharp lobes (a hard directional bounce softens), which is the
  //standard trade every engine makes for probe volumes — L1 is what Unity ships as
  //SHAr/SHAg/SHAb. ⚠ The price, measured: a probe that holds ONE delta lobe (a single
  //bright source) evaluates to 0.75× its true irradiance on a normal facing it under L1
  //(0.25 + 0.5), against 1.0625× under L2 — truncation, not a bug; the light is not lost,
  //it is spread toward the sides. Since 2026-10-06 the shipped file is L1 only (see
  //encodeProbeFile): the GPU never read anything else.
  //
  //Packs to THREE RGBA quadruplets — one per colour channel — laid out (c.x, c.y, c.z, c0)
  //so the shader can do dot(shAr, vec4(N, 1.0)).
  //`out` is a 12-float array/typed-array written as [rx,ry,rz,r0, gx,gy,gz,g0, bx,by,bz,b0].
  shPackL1: function(sh, off, out){
    off = off | 0;
    var A0 = this.SH_A[0], A1 = this.SH_A[1];
    //Basis constants, matching LightBake._shBasis: Y00 = 0.282095; Y1-1 = 0.488603·ny,
    //Y10 = 0.488603·nz, Y11 = 0.488603·nx (so coeff 1 rides N.y, 2 rides N.z, 3 rides N.x).
    var k0 = A0 * 0.282095, k1 = A1 * 0.488603;
    for(var c = 0; c < 3; c++){
      out[c * 4]     = sh[off + 3 * 3 + c] * k1;   //coeff 3 → N.x
      out[c * 4 + 1] = sh[off + 1 * 3 + c] * k1;   //coeff 1 → N.y
      out[c * 4 + 2] = sh[off + 2 * 3 + c] * k1;   //coeff 2 → N.z
      out[c * 4 + 3] = sh[off + 0 * 3 + c] * k0;   //coeff 0 → constant
    }
    return out;
  },

  //CPU twin of the shader's evaluation (tests + any CPU-side consumer): irradiance from a
  //packed L1 triple on a normal. Clamped at 0 — L1 ringing can dip negative.
  evalL1: function(packed, nx, ny, nz){
    return this.shL1Eval(packed, 0, nx, ny, nz, false);
  },

  //--- runtime light budget -----------------------------------------------------
  //Pick which lights are live this frame. Pure: caller supplies world positions.
  //  lights: [{id, kind:'point'|'spot'|'area', x, y, z, range, castShadow}]
  //          ('area' previews as a PointLight, so it counts against maxPoint.)
  //  cam:    {x, y, z}
  //  caps:   {maxPoint, maxSpot, maxShadows} (defaults DEFAULT_CAPS)
  //  prev:   the previous return value, for hysteresis (optional).
  //Returns {visibleIds:{id:1}, shadowIds:{id:1}}.
  //
  //Score = distance beyond the light's own range (a light whose sphere reaches the
  //camera scores 0 — it is visibly lighting the ground you stand on), ties broken by
  //raw distance. HYSTERESIS: a light already visible keeps a 10% score advantage, so
  //a marginally-closer newcomer does NOT evict it — every swap recompiles all
  //lights:true materials, so churn is the enemy, not staleness.
  pickActiveLights: function(lights, cam, caps, prev){
    caps = caps || this.DEFAULT_CAPS;
    var prevVis = (prev && prev.visibleIds) || {};
    var scored = [], i, l;
    for(i = 0; i < (lights || []).length; i++){
      l = lights[i];
      var dx = l.x - cam.x, dy = (l.y || 0) - (cam.y || 0), dz = l.z - cam.z;
      var dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      var beyond = l.range > 0 ? Math.max(0, dist - l.range) : 0;
      var score = beyond + dist * 1e-3; //raw distance as the tiebreak term
      if(prevVis[l.id]) score *= 0.9;   //incumbent advantage (hysteresis)
      scored.push({l: l, score: score, dist: dist});
    }
    scored.sort(function(a, b){ return a.score - b.score; });
    var visibleIds = {}, shadowCand = [], nPoint = 0, nSpot = 0;
    for(i = 0; i < scored.length; i++){
      l = scored[i].l;
      if(l.kind === 'spot'){
        if(nSpot >= (caps.maxSpot != null ? caps.maxSpot : 4)) continue;
        nSpot++;
      } else { //point + area-as-point
        if(nPoint >= (caps.maxPoint != null ? caps.maxPoint : 8)) continue;
        nPoint++;
      }
      visibleIds[l.id] = 1;
      if(l.castShadow) shadowCand.push(scored[i]);
    }
    var shadowIds = {}, maxSh = caps.maxShadows != null ? caps.maxShadows : 2;
    for(i = 0; i < shadowCand.length && i < maxSh; i++) shadowIds[shadowCand[i].l.id] = 1;
    return {visibleIds: visibleIds, shadowIds: shadowIds};
  }
};

function _alLightsClamp01(v){ v = +v; if(!(v >= 0)) return 0; return v > 1 ? 1 : v; }

function _alLightsSrgbToLinear(v){ return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }

//'#rgb' or '#rrggbb' → [r,g,b] in [0,1]; anything unparsable → white.
function _alLightsHexToRGB(hex){
  if(typeof hex !== 'string') return [1, 1, 1];
  var h = hex.replace('#', '');
  if(h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
  if(h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return [1, 1, 1];
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
}

//--- flicker noise (deterministic, allocation-free) ---------------------------------
function _alLightsHashStr(str){
  var h = 2166136261;
  for(var i = 0; i < str.length; i++){ h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
//Integer lattice hash → [0,1).
function _alLightsHash01(i, seed){
  var h = Math.imul((i | 0) ^ seed, 0x27d4eb2d);
  h ^= h >>> 15; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
//Smooth 1-D value noise in [0,1] (smoothstep between hashed lattice values).
function _alLightsVNoise(x, seed){
  var i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
  var a = _alLightsHash01(i, seed), b = _alLightsHash01(i + 1, seed);
  return a + (b - a) * u;
}
//Two octaves (detail at 2.1×, half weight) — a little ragged, still smooth.
function _alLightsFbm(x, seed){
  return (_alLightsVNoise(x, seed) * 2 + _alLightsVNoise(x * 2.1 + 17.3, seed ^ 0x5bd1e995)) / 3;
}
//Raw (un-normalised) flicker level in (0,1]: product of the three dimming bands.
function _alLightsFlickerRaw(S, a, seed, t){
  t += (seed % 100000) * 0.0137;                     //per-light phase offset
  var n1 = _alLightsFbm(t * S.slow.hz, seed ^ 0x1111);
  var n2 = _alLightsFbm(t * S.fast.hz, seed ^ 0x2222);
  var g = Math.max(0, 1 - a * S.slow.depth * n1 * n1) * Math.max(0, 1 - a * S.fast.depth * n2 * n2);
  //Sporadic dip: cell c of length `every` gets one with probability p, starting at a
  //hashed offset; envelope = quick attack (first 20%), slow recovery.
  var D = S.dip, c = Math.floor(t / D.every);
  for(var k = c - 1; k <= c; k++){                   //a dip may spill over from the previous cell
    if(_alLightsHash01(k, seed ^ 0x3333) >= D.p) continue;
    var start = k * D.every + _alLightsHash01(k, seed ^ 0x4444) * D.every;
    var u = (t - start) / D.dur;
    if(u <= 0 || u >= 1) continue;
    var env = u < 0.2 ? u / 0.2 : 0.5 + 0.5 * Math.cos(Math.PI * (u - 0.2) / 0.8);
    var depth = D.depth * (0.5 + 0.5 * _alLightsHash01(k, seed ^ 0x5555));   //not every dip equal
    g *= Math.max(0, 1 - a * depth * env);
  }
  return g;
}
