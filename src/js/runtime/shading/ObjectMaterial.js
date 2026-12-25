//ObjectMaterial — the material service for PLACED OBJECTS (not terrain).
//
//A-Frame has no post-processing stack. That is not a small detail: it means every effect
//that a normal engine would do as a screen-space pass — underwater absorption, caustics,
//atmospheric perspective, godrays, volumetric mist — has to happen INSIDE the material,
//per fragment, or it does not happen at all. So objects need a shared, extensible material
//pipeline with hooks, exactly like terrain has. This is that pipeline.
//
//WE PATCH, WE DO NOT REPLACE. Every adopted material stays a real MeshStandardMaterial and
//goes through onBeforeCompile. That is deliberate: objects are the ONLY shadow casters in
//an a-land scene (terrain can't cast — its heights are vertex displacement the depth pass
//never runs) and the only receivers of the LTC area lights we just wired up. A hand-rolled
//ShaderMaterial would throw away shadow mapping, instancing, skinning and morph targets,
//and we would spend the rest of the project re-implementing three.js. Patching keeps the
//whole stock pipeline and lets siblings ADD to it.
//
//THE HOOKS (registered through core/material-extensions.js, the same registry the terrain
//shader already offers, so a sibling repo learns ONE mechanism):
//
//  objectVertexPrelude   vertex   — uniform/function/varying declarations
//  objectVertex          vertex   — displace `transformed` (wind sway, growth)
//  objectPrelude         fragment — uniform/function declarations
//  objectSurface         fragment — before lighting: diffuseColor / roughness / metalness
//                                   (wetness, caustic projection onto the surface)
//  objectIndirect        fragment — add to `irradiance` (lux). The baked probe volume is
//                                   the first customer; three applies BRDF_Lambert
//                                   (albedo/π) for us, so hand it IRRADIANCE, not colour.
//  objectPostLight       fragment — after lighting, BEFORE fog/tonemap: operate on
//                                   gl_FragColor.rgb. Underwater tint, aerial perspective,
//                                   godrays. This is the no-post-processing escape hatch.
//
//Chunks see: vAlandWorldPos (world position), vAlandWorldNormal (world normal),
//cameraPosition (three built-in), u_alandTime, plus any uniform a sibling adds via
//addUniform(). Uniform objects are SHARED BY REFERENCE into every adopted material, so
//writing one value updates the whole world in a single assignment.
//
//BAKED PROBES. setProbeVolume() uploads the LightBake SH grid as a half-float slice atlas,
//one DataArrayTexture layer per colour (SHAr/SHAg/SHAb — the Unity packing: (c.x, c.y, c.z,
//c0) per colour channel, cosine convolution pre-folded by core/lights.shPackL1), plus a
//fourth layer holding each column's ground height for the terrain-following layout. The fragment then evaluates a
//fragment's indirect diffuse as three dot products against its real shading normal. Per
//FRAGMENT, not per instance — so indirect light varies down the wall of a house, and a
//character walking under an archway darkens as they go, with nothing re-uploaded.

ALand.runtime = ALand.runtime || {};

(function(){
  var R = ALand.runtime;

  //Shared uniform bus: the SAME uniform objects are spliced into every adopted material,
  //so one write here lights (or floods, or fogs) every object at once.
  //A null TEXTURE uniform is fine (three substitutes a default), but a null VECTOR is not:
  //WebGLUniforms.setValueV3f reads `v.x` straight off the value, so a null vec3 throws
  //"can't access property x of null" the instant the first adopted material renders. The
  //vec3s therefore start as real zero vectors, not null — u_alandShOn is what says
  //"no bake yet", and the shader early-outs on it.
  var _v3 = function(){ return (typeof THREE !== 'undefined' && THREE.Vector3) ? new THREE.Vector3() : {x: 0, y: 0, z: 0}; };
  var _v2 = function(x, y){ return (typeof THREE !== 'undefined' && THREE.Vector2) ? new THREE.Vector2(x || 0, y || 0) : {x: x || 0, y: y || 0}; };
  var _v4 = function(x, y, z, w){ return (typeof THREE !== 'undefined' && THREE.Vector4) ? new THREE.Vector4(x || 0, y || 0, z || 0, w || 0) : {x: x || 0, y: y || 0, z: z || 0, w: w || 0}; };
  var _m4 = function(){ return (typeof THREE !== 'undefined' && THREE.Matrix4) ? new THREE.Matrix4() : {}; };
  //A uniform declared `vec2 x[N]` needs a real array of N vectors from the first upload: three
  //sizes the uniform from what it is handed, and a short array leaves the tail at whatever the
  //driver happened to have.
  var _v2a = function(n){ var a = []; for(var i = 0; i < n; i++) a.push(_v2()); return a; };
  //`z` keeps an unused tile's box from being a division by zero; x does the same for its slab.
  var _v4a = function(n, z){ var a = []; for(var i = 0; i < n; i++) a.push(_v4(1, 0, z, 0)); return a; };
  var _bus = {
    u_alandTime:      {value: 0},
    //Baked probe volume (u_alandShOn = 0 until a bake lands → the fetch early-outs).
    //THREE LAYERS, ONE SAMPLER: R, G, B slice atlases (layers 0, 1, 2). They are built in
    //one pass, at one size, and disposed together — a sampler each was a texture unit apiece
    //to say the same thing three times.
    u_alandShArray:   {value: null},
    u_alandShMin:     {value: _v3()},   //vec3, world min of the probe bounds
    u_alandShInvSize: {value: _v3()},   //vec3, 1/(max-min)
    u_alandShDims:    {value: _v3()},   //vec3, probe counts per axis
    //(first, h0, 1/ln(ratio), 1 = terrain layout) — core/lights.probeLayerF's ladder.
    //w = 0 is the flat 'box' layout, which maps Y linearly over the bounds as it always did.
    u_alandShLayers:  {value: _v4(0, 1, 1, 0)},
    u_alandShOn:      {value: 0},       //0 = no probe volume

    //The sun's shadow, in the two halves an a-land scene splits it into. Both are OFF
    //(and free) until the director hands them over.
    //  the objects' half: EVSM cascades rasterized from the placed objects (TerrainSunCSM)
    u_alandCsmArray:  {value: null},
    u_alandCsmMat0:   {value: _m4()},
    u_alandCsmMat1:   {value: _m4()},
    u_alandCsmMat2:   {value: _m4()},
    u_alandCsmSize:   {value: _v3()},
    u_alandCsmParams: {value: _v4(5.0, 1e-4, 0.2, 0.2)},
    u_alandCsmBlur:   {value: 9.0},
    u_alandCsmSlab:   {value: new THREE.Vector3(0, 0, 0)},
    u_alandCsmTexel:  {value: new THREE.Vector3(0, 0, 0)},
    u_alandCsmSoften: {value: new THREE.Vector2(0.0093, 6.0)},
    u_alandCsmOn:     {value: 0},
    //Mover tiles: one array layer per moving object. Held BY REFERENCE (setSunShadow), because
    //the CSM edits them in place every frame.
    u_alandMoverInfo:  {value: _v4(0, 0, 0, 0)},
    u_alandMoverRight: {value: _v3()},
    u_alandMoverUp:    {value: _v3()},
    u_alandMoverFwd:   {value: _v3()},
    u_alandMoverBox:   {value: _v4a(8, 1)},
    u_alandMoverAux:   {value: _v4a(8, 0)},

    //THE WIND'S RESPONSE, baked by runtime/shading/WindBendField.js — a 2x2 atlas of drag
    //vectors, one band per plant height, remade around the camera each frame. Everything here
    //is global, which is the point: the bend a plant feels is a property of WHERE IT STANDS,
    //so one gust sweeps a whole treeline in sequence instead of every tree shivering on its
    //own clock, and that coherence is the single most recognisable thing about wind.
    //
    //Per-ASSET numbers deliberately do NOT live here — see u_alandWindPlant in adopt(), which
    //is a separate uniform per material, because minY/spanY/flex differ per asset while this
    //bus is shared by reference across every one of them.
    //
    //u_alandWindOn is 0 until a field is baked and the vertex hook early-outs on it, so a
    //scene with no wind pays one dynamically-uniform branch and no texture fetch.
    u_alandWindBend:        {value: null},
    u_alandWindBandOrigin:  {value: _v2a(4)},
    u_alandWindBandInvSize: {value: _v2a(4)},
    u_alandWindBandBase:    {value: 0.3},
    u_alandWindBandRatio:   {value: 4.0},
    u_alandWindInvRes:      {value: 1 / 512},
    u_alandWindOn:          {value: 0},
    //THE UNDERWATER CURRENT (see currentBendW in glsl/wind/wind.glsl). Procedural, so it is ON
    //from the start and needs no bake: an asset opts in with config.current, and every other
    //asset pays one dynamically-uniform compare. setCurrent() edits these in place.
    //  u_alandCurrent  = (dirX, dirZ, driftMs, surgePeriodS)
    //  u_alandCurrent2 = (timeS, surgeMs, on, spare) — x is written by setCurrentTime each frame
    u_alandCurrent:         {value: _v4(1, 0, 0.15, 8)},
    u_alandCurrent2:        {value: _v4(0, 0.35, 1, 0)},
    //THE HERO CASCADE — one character's own self-shadow (core/csm.DEFAULTS.hero). Present on
    //the bus for everybody, DECLARED in GLSL only under ALAND_HERO, and therefore read only by
    //the material that asked for it. A uniform nothing declares costs a null location lookup.
    //⚠ u_alandHeroMat holds the SunCSM's live Matrix4 BY REFERENCE, because the box rides the
    //character and the matrix is re-derived every frame. Do not switch this to .copy().
    u_alandHeroMap:   {value: null},
    u_alandHeroMat:   {value: new THREE.Matrix4()},
    u_alandHeroSize:  {value: 1},
    u_alandHeroSlab:  {value: 0},
    u_alandHeroTexel: {value: 0},
    u_alandHeroSelfBias: {value: 0},
    u_alandHeroOn:    {value: 0},

    //THE SKY'S MAGNITUDE, AND THE SUN'S, IN SI. The twins of terrain.frag's u_envScale /
    //u_sunLuxRGB — and they have to be twins, or a tree and the ground under it disagree about
    //how bright the day is.
    //  u_alandEnvScale — per-channel ratio putting the captured dome back onto the illuminance
    //    SkyPhotometry says the atmosphere delivers. The capture describes the sky's
    //    DISTRIBUTION honestly and its MAGNITUDE not at all (that half is downstream of the sky
    //    library's own grading choices).
    //  u_alandSunLuxRGB — the sun in lux, perpendicular to the beam, substituted for
    //    directionalLights[0].color in a-land's own shading ONLY. a-water reads that same light
    //    object behind a tone curve it cannot expose-compensate, so rewriting it is not an
    //    option; substituting here is.
    u_alandEnvScale:  {value: new THREE.Vector3(1, 1, 1)},
    u_alandSunLuxRGB: {value: new THREE.Vector3(0, 0, 0)},
    u_alandSunLuxOn:  {value: 0},
    //  the land's half: the baked horizon map, so a house standing in a mountain's shadow
    //  is actually in shadow. The terrain reads the same atlas (terrain.frag).
    u_alandHzTex:     {value: null},
    u_alandHzAtlas:   {value: _v4(1, 1, 1, 1)},
    u_alandHzOrigin:  {value: _v2()},
    u_alandHzExtent:  {value: _v2(1, 1)},
    u_alandHzK:       {value: 24},
    u_alandHzSoft:    {value: 0.03},
    u_alandHzOn:      {value: 0},

    //Sun bounce off the ground. The SAME world-extent lightmap the terrain samples (the
    //bake's ao / bent normal / sky visibility), handed over by the director so an object
    //standing in a canyon is filled by the sunlit wall exactly as the canyon floor is.
    //Off until then, and the fetch early-outs on u_alandGndOn.
    u_alandGndTex:    {value: null},
    u_alandGndOrigin: {value: _v2()},
    u_alandGndExtent: {value: _v2(1, 1)},
    //What the ground under this object bounces. A single scene-wide colour, not a lookup:
    //a per-object ground tint would need its own streamed albedo map, which is a bigger
    //change than this term is worth. Seeded from LightBake.DEFAULT_ALBEDO.
    u_alandGndAlbedo: {value: _v3()},
    u_alandGndOn:     {value: 0},

    //THE SKY VOLUME (setSkyVolume, LightBake's sky volume): the sky a MOVING receiver sees, on a
    //terrain-following grid. One R8 array texture: heights.length visibility layers, then the
    //column ground as hi/lo layers. Frame = (originX, originZ, 1/extentX, 1/extentZ); ground =
    //(lo, span); H = the sample heights above ground (up to 6); N = how many there are.
    u_alandSkyVol:       {value: null},
    u_alandSkyVolOn:     {value: 0},
    u_alandSkyVolFrame:  {value: _v4(0, 0, 1, 1)},
    u_alandSkyVolGround: {value: _v2(0, 1)},
    u_alandSkyVolH:      {value: [0.5, 1.5, 3, 6, 12, 24]},
    u_alandSkyVolN:      {value: 6},

    //WET FOOTPRINTS ON OBJECTS: ImpressionField's windows (the same textures the terrain
    //reads), whose A channel holds the water a wet sole left on a placed object or a deck
    //(a rock's shoulder, a bridge's planks). Handed over by the director while a field lives
    //(setPrintWindows); 0 = off. The NEAR window only (5 mm, ~10 m round the visitor): one
    //texture unit on every object, where texture units are already counted (see GLSL3 below),
    //and near is where a wet print on a plank is looked at.
    u_alandPrintOrigin:    {value: _v2()},
    u_alandPrintExtent:    {value: _v2(1, 1)},
    u_alandPrintOn:        {value: 0}
  };

  //The ground colour the bounce assumes before anyone says otherwise. Same mid-grey the
  //light bake falls back to for unpainted terrain (LightBake.DEFAULT_ALBEDO), read through
  //the module when it is loaded so the two cannot drift apart.
  (function(){
    var B = ALand.runtime && ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    var d = (B && B.DEFAULT_ALBEDO) || [0.34, 0.32, 0.29];
    var g = _bus.u_alandGndAlbedo.value;
    g.x = d[0]; g.y = d[1]; g.z = d[2];
  })();

  //Extension-registered uniforms (a-water's caustic texture, a-starry-sky's aerial-
  //perspective params...). Kept separate so we never collide with our own names.
  var _extraUniforms = {};

  //Every material we have adopted, so a later setProbeVolume/registerExtension can find
  //them. WeakSet would be tidier but we need to iterate; materials are disposed by the
  //instancer, which calls release().
  var _adopted = [];

  //"Have I already patched this material?" MUST NOT be answered by material.userData.
  //
  //userData is SERIALIZED. GLTFExporter writes it to the material's `extras`, and on the way
  //back in GLTFLoader does `Object.assign(material.userData, extras)` — so an asset that was
  //re-exported from the editor after being adopted (which is every asset configured through
  //the Materials tab) comes back off disk already claiming `_alandAdopted: true`. adopt()
  //then skips it: no world-position varying, no fog repair, no probe irradiance, no horizon
  //shadow. One asset in a world renders unlike every other and nothing errors.
  //
  //A WeakSet cannot round-trip through a file, which is the whole point. Keyed on the live
  //material object, cleared when it is collected.
  var _adoptedSet = new WeakSet();
  //Same reasoning, same mechanism, for the SI-magnitude patch: "have I wrapped this material?"
  //and "did the substitution actually land?" are two different questions and NEITHER may be
  //answered from userData, for exactly the round-trip reason above. _photometrySet is the
  //wrapper; _photometryLanded is whether applyPhotometry succeeded at compile time — a material
  //can be in the first and not the second, which is precisely the state that reads as "patched"
  //in an audit while rendering black.
  var _photometrySet = new WeakSet();
  var _photometryLanded = new WeakSet();
  var _photometryWarned = new WeakSet();
  //The final fragment source, per material, so a black object can be interrogated instead of
  //theorised about. See dumpPhotometry().
  var _photometrySrc = new WeakMap();
  //⚠ THE SHADER OBJECT, not the material. A lit material has NO `.uniforms` — three puts that
  //only on ShaderMaterial — so the live uniform table exists exclusively on the `shader` handed
  //to onBeforeCompile. dumpPhotometry used to ask `m.uniforms`, which is undefined on every
  //MeshStandardMaterial in existence, so its `sharesBus` answered FALSE for everything and
  //looked exactly like the by-reference bus having been broken. A diagnostic that cries wolf is
  //worse than no diagnostic: keep the handle and ask the real table.
  var _photometryShader = new WeakMap();
  var _skyVolTex = null;      //setSkyVolume's upload (owned here)
  var _probesLoaded = false;   //a bake's SH atlas is uploaded (so the Preview toggle has something to show)

  //Bumped whenever the injected GLSL changes (a sibling registers a new chunk). Rides in
  //the program cache key so three recompiles instead of reusing a stale program.
  var _generation = 0;

  //--- a sibling's caustics (a-water WATER-TYPES Phase 9b) --------------------------------------
  //a-land owns the caustic look on everything it shades, so objects run the SAME math as the
  //terrain: the span between terrain.frag's @aland-caustics markers, cut out of the terrain
  //source once. One copy, and no new generated file for every page to load.
  //
  //ARMED LAZILY. Nothing is compiled in until a sibling first hands caustics over
  //(TerrainMaterial.setCaustics calls armCaustics), because the receive costs texture units
  //per object program (the pattern, the water light, the flow window and field cascade 0) and a
  //scene without an ocean should not pay them. Arming recompiles every adopted material once, at load, the same moment a-water
  //removes its SpotLight projector (which recompiles them anyway and gives the two units back).
  var _causticsArmed = false;
  var _photometryCaustics = [];   //materials that asked ensurePhotometry for the caustics (recompiled on arming)
  //THE FIELD ATLAS (FieldAtlas.js): its uniforms ride the bus, by reference, and its lookups go in
  //ahead of every chunk that reads it (PRINT_GLSL, SUN_GLSL, the caustic span).
  var FA = R.FieldAtlas || null;
  if(FA) for(var _fk in FA.uniforms) _bus[_fk] = FA.uniforms[_fk];
  function _fieldGlsl(){ return FA ? FA.GLSL : ''; }

  //FEWER TEXTURES FOR THREE'S OWN CHUNKS, so an object with every map still fits in 16 with ours.
  //(1) glTF packs occlusion, roughness and metalness into ONE image, and three binds it once per
  //slot. Where the slots hold the same texture object its UVs are the same too, so read it once.
  //(2) The area lights' two tables are in the field atlas.
  //(3) scene.environment, where it is the sky SkyEnvironment captured, is in there too. A material
  //with an envMap of its own (a reflection probe), or a scene lit by somebody else's, keeps three's.
  //What a material shares is decided as it is about to draw (_wantShare, from the hook below),
  //because only then is its scene known; three builds the program right after. The key names it.
  var _shareWant = new WeakMap();
  function _wantShare(m, scene){
    var r = m.roughnessMap, was = _shareWant.get(m), env = was & 4;
    if(m.envMap || !FA) env = 0;
    //(a pass that stands the environment down does not decide it: no recompile there and back)
    else if(scene && scene.environment) env = scene.environment === FA.H.source('ENV') ? 4 : 0;
    return (r && m.metalnessMap === r ? 1 : 0) + (r && m.aoMap === r ? 2 : 0) + env;
  }
  function _shareOf(m){ return _shareWant.has(m) ? _shareWant.get(m) : _wantShare(m, null); }
  function _shareKey(m){ return '-sh' + _shareOf(m); }
  function _shareSamplers(shader, m, withFields){
    var C = THREE.ShaderChunk, share = m ? _shareOf(m) : 0;
    var swap = function(chunk, pairs){
      var src = C && C[chunk], inc = '#include <' + chunk + '>';
      if(typeof src !== 'string' || shader.fragmentShader.indexOf(inc) === -1) return;
      for(var i = 0; i < pairs.length; i++) src = src.split(pairs[i][0]).join(pairs[i][1]);
      shader.fragmentShader = shader.fragmentShader.replace(inc, function(){ return src; });
    };
    var ORM = 'texture2D( roughnessMap, vRoughnessMapUv )';
    if(share & 1) swap('metalnessmap_fragment', [['texture2D( metalnessMap, vMetalnessMapUv )', ORM]]);
    if(share & 2) swap('aomap_fragment', [['texture2D( aoMap, vAoMapUv )', ORM]]);
    if(withFields && FA) swap('lights_physical_pars_fragment', [
      ['texture2D( ltc_1, uv )', 'alandFieldF(FF_LTC1, uv)'], ['texture2D( ltc_2, uv )', 'alandFieldF(FF_LTC2, uv)']]);
    if(withFields && FA && (share & 4)){
      swap('envmap_physical_pars_fragment', [['textureCubeUV( envMap, ', 'alandEnvAt( ']]);
      var CUBE = '#include <cube_uv_reflection_fragment>';
      shader.fragmentShader = shader.fragmentShader.replace(CUBE, function(){
        return [CUBE, '#ifdef ENVMAP_TYPE_CUBE_UV', FA.ENV_GLSL, '#endif'].join('\n');
      });
    }
  }

  var _causticSpanCache = null;
  function _causticSpan(){
    if(_causticSpanCache !== null) return _causticSpanCache || null;
    var src = ALand.runtime.shaders && ALand.runtime.shaders.terrainFrag;
    var B = '// @aland-caustics-begin', E = '// @aland-caustics-end';
    var a = (typeof src === 'string') ? src.indexOf(B) : -1;
    var b = (a >= 0) ? src.indexOf(E, a) : -1;
    if(a < 0 || b < 0){
      console.warn('[ObjectMaterial] terrain.frag has no @aland-caustics span — objects will not ' +
                   'receive the water caustics (regenerate shaders.js?).');
      _causticSpanCache = '';
      return null;
    }
    _causticSpanCache = src.slice(a + B.length, b);
    return _causticSpanCache;
  }

  //--- the tone map three will not give us offscreen ------------------------------------------
  //THE OBJECT HALF OF terrain.frag's u_offscreenTone, and the same bug. The lux this file
  //substitutes for the sun is paid back by renderer.toneMappingExposure (~1.8e-5 at noon), but
  //three applies the tone map — exposure included — ONLY when the draw goes to the canvas. So in
  //any render target an object lands ~55,000x hot: a-water's underwater mirror and Snell's window
  //(captured under NoToneMapping; it grades them itself on sampling) showed every object we light
  //as pure white, first seen on peaceful-island's Liam (2026-09-27). The terrain has carried the
  //fix since round 13; objects took the lux and never the payback. Same rule as there: the
  //library that moved the exposure owns the consequence, because the capture is a mixed-unit
  //buffer no single scale on the sampling side can correct.
  //
  //ONE CURVE, THE TERRAIN'S. The function is cut out of terrain.frag by name (the caustic span's
  //trick, without markers so no shader regen is needed), and fed by the same decision,
  //TerrainMaterial.resolveOffscreenTone, per draw from material.onBeforeRender (three calls it
  //with the target bound, before the uniform upload). The shader only reads it under
  //`#ifndef TONE_MAPPING`, three's own screen-versus-target answer, so on screen it is inert.
  //
  //The uniform keeps the terrain's name, so the cut function compiles unchanged, but it is a
  //SEPARATE object from the terrain's: each is written per draw immediately before it is read,
  //so neither needs the other.
  var _offscreenToneUniform = {value: new THREE.Vector2(1, 0)};
  var _offscreenToneSpanCache = null;
  function _offscreenToneSpan(){
    if(_offscreenToneSpanCache !== null) return _offscreenToneSpanCache || null;
    var src = ALand.runtime.shaders && ALand.runtime.shaders.terrainFrag;
    var a = (typeof src === 'string') ? src.indexOf('vec3 alandRRTAndODTFit(') : -1;
    var f = (a >= 0) ? src.indexOf('vec3 alandOffscreenToneMap(', a) : -1;
    var open = (f >= 0) ? src.indexOf('{', f) : -1;
    var end = -1;
    //The closing brace of alandOffscreenToneMap, by depth — its body holds two const mat3( ... )
    //initialisers but no braces, so this finds the function's own.
    for(var i = open, depth = 0; open >= 0 && i < src.length; i++){
      var ch = src.charAt(i);
      if(ch === '{') depth++;
      else if(ch === '}' && --depth === 0){ end = i + 1; break; }
    }
    if(end < 0){
      console.warn('[ObjectMaterial] terrain.frag has no alandOffscreenToneMap — objects will ' +
                   'land at raw lux in render targets (white in a-water\'s underwater mirror).');
      _offscreenToneSpanCache = '';
      return null;
    }
    _offscreenToneSpanCache = 'uniform vec2 u_offscreenTone;\n' + src.slice(a, end);
    return _offscreenToneSpanCache;
  }
  //After <tonemapping_fragment> (so anything a sky adds inside that chunk is paid back with the
  //rest) and before <colorspace_fragment>: the terrain's slot, after its lighting and aerial
  //perspective and before its encode and fog.
  function _spliceOffscreenTone(shader){
    var T = '#include <tonemapping_fragment>';
    var span = _offscreenToneSpan();
    if(!span || shader.fragmentShader.indexOf(T) === -1) return false;
    if(shader.fragmentShader.indexOf('alandOffscreenToneMap') !== -1) return false;
    shader.fragmentShader = span + '\n' + shader.fragmentShader.replace(T, [
      T,
      '#ifndef TONE_MAPPING',
      '  gl_FragColor.rgb = alandOffscreenToneMap(max(gl_FragColor.rgb, vec3(0.0)));',
      '#endif'
    ].join('\n'));
    shader.uniforms.u_offscreenTone = _offscreenToneUniform;
    return true;
  }
  var _offscreenToneHooked = new WeakSet();
  function _hookOffscreenTone(m){
    if(_offscreenToneHooked.has(m)) return;
    _offscreenToneHooked.add(m);
    var prev = m.onBeforeRender;
    m.onBeforeRender = function(renderer, scene){
      if(prev) prev.apply(this, arguments);
      if(FA) FA.flush(renderer);
      //What it can share is a program choice (_shareSamplers). It changes when the sky's capture
      //arrives, or when a map is swapped without needsUpdate (three allows that; here it can
      //split an ORM set).
      var share = _wantShare(m, scene);
      if(_shareWant.get(m) !== share){
        _shareWant.set(m, share);
        m.needsUpdate = true;
      }
      var TM = ALand.runtime.TerrainMaterial;
      var r = TM && TM.resolveOffscreenTone ? TM.resolveOffscreenTone(renderer) : {exposure: 1, mode: 0};
      _offscreenToneUniform.value.set(r.exposure, r.mode);
    };
  }

  //The span's lookups on the object side. Field cascade 0 only (256 m around the camera at 1 m,
  //which covers anything seen underwater or beside a bank); beyond it there is no water.
  //highp: the level is a world Y, and a default-precision sampler reads it at ~fp16.
  var OBJ_CAUSTIC_LOOKUPS = [
    'uniform vec2  u_waterFieldCenter[3];',
    'uniform float u_waterFieldHalfWidth[3];',
    'uniform float u_waterFieldOn;',
    'vec4 alandObjWaterField(vec2 xz, out float inside) {',
    '  vec2 uv = (xz - u_waterFieldCenter[0]) / (2.0 * u_waterFieldHalfWidth[0]) + 0.5;',
    '  inside = (u_waterFieldOn > 0.5 && all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)))) ? 1.0 : 0.0;',
    '  return alandFieldF(FF_WATER0, uv);',
    '}',
    'float alandCausticLevelAt(vec2 xz) {',
    '  float inside; vec4 f = alandObjWaterField(xz, inside);',
    '  return inside > 0.5 ? f.r : -1.0e4;',
    '}',
    'vec3 alandCausticShoreAt(vec2 xz) {',
    '  float inside, ix, iz;',
    '  vec4 f = alandObjWaterField(xz, inside);',
    '  if (inside < 0.5) return vec3(1.0e4, 0.0, 0.0);',
    '  float sx = alandObjWaterField(xz + vec2(1.0, 0.0), ix).b;',
    '  float sz = alandObjWaterField(xz + vec2(0.0, 1.0), iz).b;',
    '  return vec3(max(-f.b, 0.0), sx - f.b, sz - f.b);',   //the shore distance rises toward the water
    '}'
  ].join('\n');

  function _vec3(x, y, z){ return new THREE.Vector3(x, y, z); }

  //--- the injected GLSL --------------------------------------------------------------

  //Declared once in the fragment shader: the probe fetch + evaluation. Cheap enough to
  //always compile in — it early-outs on u_alandShOn.
  //THE VOLUME IS A SLICE ATLAS IN A sampler2DArray, NOT A sampler3D: ARRAY LAYER = colour
  //channel (0 R, 1 G, 2 B; 3 = the column ground heights), and inside a layer the ny Y-slices
  //are packed left-to-right. Hardware bilinear gives X/Z filtering inside a slice; we lerp
  //between two slices by hand for Y, which is what lets Y be NON-UNIFORM — the terrain
  //layout's ladder is a log mapping no 3D texture's linear filter could follow. Six fetches
  //per fragment (plus one for the ground under it).
  //
  //Atlas layout: width = nx * ny (slice iy occupies columns [iy*nx, (iy+1)*nx)), height = nz.
  //Layer 3 uses only slice 0's columns: R + G = the column's ground height above
  //u_alandShMin.y, split hi + lo across two halves (one half float alone is 2 m coarse at
  //2 km; the sum of two is centimetre-true, and bilinear filtering is linear so it stays so).
  var PROBE_GLSL = [
    'uniform sampler2DArray u_alandShArray;',
    'uniform vec3 u_alandShMin;',
    'uniform vec3 u_alandShInvSize;',
    'uniform vec3 u_alandShDims;',   // (nx, ny, nz)
    'uniform vec4 u_alandShLayers;', // (first, h0, 1/ln ratio, terrain layout?)
    'uniform float u_alandShOn;',
    '',
    '// One slice fetch. `sy` is the integer slice index along Y. The x coordinate is',
    '// clamped to the slice INTERIOR (half a texel in from each edge) so bilinear',
    '// filtering can never bleed across into the neighbouring slice.',
    'vec4 alandShSlice(float chan, vec2 xz, float sy) {',
    '  float nx = u_alandShDims.x;',
    '  float ny = u_alandShDims.y;',
    '  float nz = u_alandShDims.z;',
    '  float col = clamp(xz.x * (nx - 1.0) + 0.5, 0.5, nx - 0.5);',
    '  float row = clamp(xz.y * (nz - 1.0) + 0.5, 0.5, nz - 0.5);',
    '  vec2 uv = vec2((sy * nx + col) / (nx * ny), row / nz);',
    '  return texture(u_alandShArray, vec3(uv, chan));',
    '}',
    '',
    '// Baked indirect irradiance (lux) at a world point, on a normal. The SH-L1',
    '// coefficients already carry the cosine-lobe convolution (core/lights.shPackL1),',
    '// so evaluation is one dot product per colour channel.',
    'vec3 alandProbeIrradiance(vec3 wpos, vec3 N) {',
    '  if (u_alandShOn < 0.5) return vec3(0.0);',
    '  vec3 t = clamp((wpos - u_alandShMin) * u_alandShInvSize, 0.0, 1.0);',
    '  float fy;',
    '  if (u_alandShLayers.w > 0.5) {',
    '    // Terrain-following: height above THIS column\'s ground, through the ladder inverse',
    '    // (core/lights.probeLayerF — keep the two in step).',
    '    vec2 gb = alandShSlice(3.0, t.xz, 0.0).rg;',
    '    float h = wpos.y - (u_alandShMin.y + gb.x + gb.y);',
    '    fy = log(max(h - u_alandShLayers.x, 0.0) / u_alandShLayers.y + 1.0) * u_alandShLayers.z;',
    '    fy = clamp(fy, 0.0, u_alandShDims.y - 1.0);',
    '  } else {',
    '    fy = t.y * (u_alandShDims.y - 1.0);',
    '  }',
    '  float y0 = floor(fy);',
    '  float y1 = min(y0 + 1.0, u_alandShDims.y - 1.0);',
    '  float fr = fy - y0;',
    '  vec4 n1 = vec4(N, 1.0);',
    '  vec4 r = mix(alandShSlice(0.0, t.xz, y0), alandShSlice(0.0, t.xz, y1), fr);',
    '  vec4 g = mix(alandShSlice(1.0, t.xz, y0), alandShSlice(1.0, t.xz, y1), fr);',
    '  vec4 b = mix(alandShSlice(2.0, t.xz, y0), alandShSlice(2.0, t.xz, y1), fr);',
    '  vec3 e = vec3(dot(r, n1), dot(g, n1), dot(b, n1));',
    '  return max(e, vec3(0.0));   // L1 ringing can dip negative',
    '}'
  ].join('\n');

  //SUN BOUNCE OFF THE GROUND — the object half of terrain.frag's sunGroundBounce().
  //
  //The light bake deliberately never traces the sun, so that a time-of-day change cannot
  //stale it (LightBake.js: "SKY is not path-traced"). Its whole budget is placed lamps.
  //That left the single most visible bounce in an outdoor scene — sunlit ground throwing
  //light back up — missing from the probe volume entirely, so an object standing in a
  //canyon got no fill from the sunlit wall opposite. This puts it back analytically from
  //the bake's visibility fields, which means no re-bake and it tracks the sun as it moves.
  //
  //Derivation (identical to the terrain's, kept in step with it deliberately): the bake's
  //ray fan is cosine-distributed, so 1 - skyVis is already the cosine-weighted fraction of
  //the hemisphere filled by ground rather than sky. Ground lit by irradiance E re-radiates
  //E*albedo/PI, and integrating that constant radiance over the blocked solid angle
  //multiplies by PI again — the two cancel, leaving E_ground * albedo * (1 - skyVis).
  //bentN.y weights "the occluder is below me (ground)" against "above me (a roof)".
  //
  //Returns IRRADIANCE in lux, so the caller adds it to `irradiance` and three's stock
  //RE_IndirectDiffuse gives it the same Lambert response as the sky's — exactly the
  //argument that governs the probe term above.
  var GROUND_GLSL = [
    'uniform sampler2D u_alandGndTex;',
    'uniform vec2 u_alandGndOrigin;',
    'uniform vec2 u_alandGndExtent;',
    'uniform vec3 u_alandGndAlbedo;',
    'uniform float u_alandGndOn;',
    '',
    'vec3 alandGroundBounce(vec3 wpos, vec3 L, vec3 lightColor) {',
    '  if (u_alandGndOn < 0.5) return vec3(0.0);',
    '  vec2 uv = (wpos.xz - u_alandGndOrigin) / u_alandGndExtent;',
    '  // Off the baked footprint reads as open sky, which is the same answer as no bake.',
    '  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec3(0.0);',
    '  vec4 lm = texture2D(u_alandGndTex, uv);',
    '  // R = ao, GB = bent normal XZ (signed), A = sky visibility. Bent Y is reconstructed:',
    '  // the vector is unit length and never points into the ground, so the root is unique.',
    '  vec2 bxz = lm.gb * 2.0 - 1.0;',
    '  float bentY = sqrt(max(1.0 - dot(bxz, bxz), 0.0));',
    '  return lightColor * max(L.y, 0.0) * u_alandGndAlbedo * (1.0 - lm.a) * bentY;',
    '}'
  ].join('\n');

  //HOW MUCH OF THE SKY AN OBJECT'S POINT CAN SEE — the occlusion of its sky light (the
  //environment's diffuse AND its reflection). David, 2026-12-06: a bridge in a gorge under the
  //Kapoks glowed while the shaded ground beside it was dark. Its sun WAS shadowed; the light was
  //the sky, which objects took at full strength everywhere while the terrain occludes its own.
  //
  //ONE RULE FOR EVERY OBJECT — tree, shrub, rock, house, bridge: its sky is occluded by the
  //terrain and by every OTHER object, never by itself (LightBake's object sky pass, three samples
  //up the instance's box, shipped as lighting-objects.json). It rides per instance in
  //aAlandFadeCut.yzw (no extra vertex attribute — programs already use 13–15 of 16):
  //  .y = 1 + bottom·65536 + mid·256 + top (bytes; 0 = no data), exact in a float (< 2^24)
  //  .z = the box's bottom Y, .w = its height (world metres)
  //Decoded once per vertex; per fragment the value is interpolated by height between the
  //samples at OBJ_SKY_HEIGHTS (LightBake: 0.15 / 0.5 / 0.9 — check-export pins the match).
  //An instance with no data (an unbaked world, a moved object, a non-instanced mesh) takes the
  //terrain skyline alone (alandHorizonSkyVis, SUN_GLSL).
  var SKY_VARYINGS = 'varying vec4 vAlandSky;\nvarying vec2 vAlandSkyH;';
  var SKY_VERTEX = [
    '#ifdef USE_INSTANCING',
    '  {',
    '    float alandP = floor(aAlandFadeCut.y + 0.5);',
    '    vAlandSkyH = aAlandFadeCut.zw;',
    '    if (alandP > 0.5) {',
    '      alandP -= 1.0;',
    '      float alandT = mod(alandP, 256.0); alandP = floor(alandP / 256.0);',
    '      float alandM = mod(alandP, 256.0); float alandB = floor(alandP / 256.0);',
    '      vAlandSky = vec4(alandB / 255.0, alandM / 255.0, alandT / 255.0, 1.0);',
    '    } else { vAlandSky = vec4(0.0); }',
    '  }',
    '#else',
    '  vAlandSky = vec4(0.0); vAlandSkyH = vec2(0.0);',
    '#endif'
  ].join('\n');
  //terrain.frag's skyMultiBounce, verbatim (Jimenez, GTAO 2016): visibility is a single-bounce
  //integral, and taken literally a pocket goes black — the walls' own bounce comes back in
  //proportion to albedo. The terrain applies it to its sky term; objects and characters beside
  //it must too. Guarded: both sky lookups below carry it, and a program must define it once.
  var MB_GLSL = [
    '#ifndef ALAND_SKY_MB',
    '#define ALAND_SKY_MB',
    'vec3 alandSkyMultiBounce(float vis, vec3 alb) {',
    '  vec3 a =  2.0404 * alb - 0.3324;',
    '  vec3 b = -4.7951 * alb + 0.6417;',
    '  vec3 c =  2.7552 * alb + 0.6903;',
    '  return max(vec3(vis), ((vis * a + b) * vis + c) * vis);',
    '}',
    '#endif'
  ].join('\n');
  var SKYVIS_GLSL = [
    MB_GLSL,
    'float alandSkyVisAt(vec3 wpos) {',
    '  if (vAlandSky.w > 0.5 && vAlandSkyH.y > 1e-3) {',
    '    float t = clamp((wpos.y - vAlandSkyH.x) / vAlandSkyH.y, 0.0, 1.0);',
    '    return t < 0.5 ? mix(vAlandSky.x, vAlandSky.y, clamp((t - 0.15) / 0.35, 0.0, 1.0))',
    '                   : mix(vAlandSky.y, vAlandSky.z, clamp((t - 0.5) / 0.4, 0.0, 1.0));',
    '  }',
    '  return alandHorizonSkyVis(wpos.xz);',
    '}'
  ].join('\n');

  //THE SKY A MOVING RECEIVER SEES — a character, an avatar: what SKYVIS_GLSL is for a placed
  //object, read live from the sky volume (LightBake; the same rules — terrain and every object,
  //solids opaque, foliage scattering — on a terrain-following grid, since a walker has no baked
  //instance). The point's height above its column's ground picks the two layers around it.
  //Above the top layer: the top layer. Off the grid, or with no volume: the terrain skyline.
  //Needs SUN_GLSL (alandHorizonSkyVis) before it.
  var SKYVOL_GLSL = [
    MB_GLSL,
    'uniform sampler2DArray u_alandSkyVol;',
    'uniform float u_alandSkyVolOn;',
    'uniform vec4 u_alandSkyVolFrame;',
    'uniform vec2 u_alandSkyVolGround;',
    'uniform float u_alandSkyVolH[6];',
    'uniform float u_alandSkyVolN;',
    'float alandSkyVolAt(vec3 wpos) {',
    '  vec2 uv = (wpos.xz - u_alandSkyVolFrame.xy) * u_alandSkyVolFrame.zw;',
    '  if (u_alandSkyVolOn < 0.5 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0))))',
    '    return alandHorizonSkyVis(wpos.xz);',
    '  float n = u_alandSkyVolN;',
    //hi/lo survive the linear filter exactly (LightBake.encodeSkyVolume): 255·256·hi + 255·lo
    '  float gh = texture(u_alandSkyVol, vec3(uv, n)).r, gl = texture(u_alandSkyVol, vec3(uv, n + 1.0)).r;',
    '  float h = wpos.y - (u_alandSkyVolGround.x + (gh * 65280.0 + gl * 255.0) / 65535.0 * u_alandSkyVolGround.y);',
    '  float lo = 0.0, t = 0.0;',
    '  if (h > u_alandSkyVolH[0]) {',
    '    lo = n - 1.0;',
    '    for (int i = 0; i < 5; i++) {',
    '      if (float(i) + 1.0 >= n) break;',
    '      if (h < u_alandSkyVolH[i + 1]) { lo = float(i); t = (h - u_alandSkyVolH[i]) / (u_alandSkyVolH[i + 1] - u_alandSkyVolH[i]); break; }',
    '    }',
    '  }',
    '  float a = texture(u_alandSkyVol, vec3(uv, lo)).r;',
    '  float b = texture(u_alandSkyVol, vec3(uv, min(lo + 1.0, n - 1.0))).r;',
    '  return mix(a, b, clamp(t, 0.0, 1.0));',
    '}'
  ].join('\n');

  //WET FOOTPRINTS ON AN OBJECT'S TOP (David, 2026-11-27: "when running on rock or wood and our
  //feet are wet, we should leave dark footprints behind that fade with time"). The water a sole
  //left is ImpressionField's A channel (prints whose footing was an object or a deck; they dry
  //on its own clock), read at the fragment's world XZ on surfaces that face up: planks and a
  //rock's shoulder take it, a wall or a deck's underside never does. Wet wood and stone darken
  //(water fills the grain) and gloss a little.
  var PRINT_GLSL = [
    'uniform vec2 u_alandPrintOrigin;',
    'uniform vec2 u_alandPrintExtent;',
    'uniform float u_alandPrintOn;',
    '',
    'float alandObjectPrintWet(vec3 wpos, vec3 wn) {',
    '  if (u_alandPrintOn < 0.5 || wn.y < 0.6) return 0.0;',
    '  vec2 un = (wpos.xz - u_alandPrintOrigin) / u_alandPrintExtent;',
    '  if (any(lessThan(un, vec2(0.0))) || any(greaterThan(un, vec2(1.0)))) return 0.0;',
    '  // faded out over the window\'s last 10 %: no hard edge where it recentres',
    '  vec2 e = min(un, 1.0 - un);',
    '  float edge = smoothstep(0.0, 0.1, min(e.x, e.y));',
    '  return smoothstep(0.6, 0.85, wn.y) * edge * clamp(alandFieldH(FH_IMP_NEAR, un).a, 0.0, 1.0);',
    '}'
  ].join('\n');

  //THE SUN'S SHADOW ON AN OBJECT. Two independent occluders, multiplied:
  //
  //  1. the OBJECTS, via TerrainSunCSM's EVSM cascades — a house shadows the shed next to
  //     it, a tree shadows the path under it;
  //  2. the LAND, via the baked horizon map — the same lookup the terrain does for itself
  //     (terrain.frag), because a heightfield's sun visibility is closed-form. Without this
  //     an object in a valley shadow blazes away in full sun while the ground it stands on
  //     is dark, and it reads as pasted-on.
  //
  //Both are transcriptions of core/csm.js and runtime/terrain/HorizonShadow.js — the same
  //math terrain.frag runs. ⚠ This is GLSL3 now (adopt() sets glslVersion), but it stays
  //written in the GLSL1 dialect throughout because three's compatibility macros map it —
  //EXCEPT array sampling, which no macro covers and which is spelled texture(...) by hand.
  var SUN_GLSL = [
    //ONE sampler2DArray, layer i == cascade i — the same texture terrain.frag binds as
    //u_csmArray. Three samplers became one; see TerrainSunCSM's banner.
    'precision highp sampler2DArray;',
    'uniform sampler2DArray u_alandCsmArray;',
    'uniform mat4 u_alandCsmMat0;',
    'uniform mat4 u_alandCsmMat1;',
    'uniform mat4 u_alandCsmMat2;',
    'uniform vec3 u_alandCsmSize;',
    'uniform vec4 u_alandCsmParams;',   // expC, minVariance, lightBleed, fadeFraction
    'uniform float u_alandCsmBlur;',
    'uniform float u_alandCsmOn;',
    // Contact hardening: the slab in metres turns a normalized depth gap into an
    // occluder-receiver distance; the texel in metres turns the penumbra into a mip.
    'uniform vec3 u_alandCsmSlab;',
    'uniform vec3 u_alandCsmTexel;',
    'uniform vec2 u_alandCsmSoften;',   // sun angular diameter, max mip
    //Only the hero's own material compiles these — see applyPhotometry's `hero` option.
    '#ifdef ALAND_HERO',
    'uniform sampler2D u_alandHeroMap;',
    'uniform mat4 u_alandHeroMat;',
    'uniform float u_alandHeroSize;',
    'uniform float u_alandHeroSlab;',
    'uniform float u_alandHeroTexel;',
    'uniform float u_alandHeroSelfBias;',   // metres; see alandCsmCascades
    'uniform float u_alandHeroOn;',
    '#endif',
    '',
    'uniform vec3 u_alandEnvScale;',
    'uniform vec3 u_alandSunLuxRGB;',
    'uniform float u_alandSunLuxOn;',
    '',
    'uniform sampler2D u_alandHzTex;',
    'uniform vec4 u_alandHzAtlas;',     // cols, rows, sliceW, sliceH (texels)
    'uniform vec2 u_alandHzOrigin;',
    'uniform vec2 u_alandHzExtent;',
    'uniform float u_alandHzK;',
    'uniform float u_alandHzSoft;',
    'uniform float u_alandHzOn;',
    '',
    'float alandCsmCheb(vec2 m, float d) {',
    '  if (d <= m.x) return 1.0;',
    '  float variance = max(m.y - m.x * m.x, u_alandCsmParams.y);',
    '  float diff = d - m.x;',
    '  return variance / (variance + diff * diff);',
    '}',
    '',
    //CONTACT HARDENING, the twin of terrain.frag's csmPenumbraMip. These two functions must
    //stay identical: the ground and the objects standing on it sample the same cascades, and
    //a drift between them shows as a shadow that changes shape where it crosses from one
    //onto the other. sun-csm.test.js compares them and fails if they diverge — which it did
    //when this half was left behind.
    'float alandCsmMip(vec4 m, vec3 sc, float slabM, float texelM, float pLit) {',
    '  if (slabM <= 0.0 || texelM <= 0.0) return 0.0;',
    '  if (pLit > 0.99) return 0.0;',
    '  float c = u_alandCsmParams.x;',
    '  float warped = (m.x - pLit * exp(c * sc.z)) / (1.0 - pLit);',
    '  if (warped <= 0.0) return 0.0;',
    '  float zBlocker = log(warped) / c;',
    '  float gap = (sc.z - zBlocker) * slabM;',
    '  if (gap <= 0.0) return 0.0;',
    '  float texels = gap * u_alandCsmSoften.x / texelM;',
    '  float base = u_alandCsmBlur;',
    '  if (texels <= base) return 0.0;',
    '  return min(log2(texels / base), u_alandCsmSoften.y);',
    '}',
    '',
    //The two halves of a sample that do not care WHERE the moments came from. Split out so
    //the only difference between sampling a cascade layer and sampling the standalone hero
    //map is the two fetches — the maths cannot drift between them because there is one copy.
    'float alandCsmLodFor(vec4 mS, vec3 sc, float slabM, float texelM) {',
    '  float pLitS = 1.0;',
    '  if (mS.x >= 0.999) {',
    '    pLitS = min(alandCsmCheb(mS.xy,  exp( u_alandCsmParams.x * sc.z)),',
    '               alandCsmCheb(mS.zw, -exp(-u_alandCsmParams.x * sc.z)));',
    '  }',
    '  return alandCsmMip(mS, sc, slabM, texelM, pLitS);',
    '}',
    '',
    'float alandCsmFromMoments(vec4 m, vec3 sc) {',
    //A real occluder always has M1 = E[exp(c*z)] >= 1 (z in [0,1], and the blur is a convex
    //average, which preserves the floor). M1 < 1 can therefore ONLY be the empty-target
    //clear baseline — read it as lit. See core/csm.evsmShadow for the long version.
    '  if (m.x < 0.999) return 1.0;',
    '  float c = u_alandCsmParams.x;',
    '  float pPos = alandCsmCheb(m.xy,  exp( c * sc.z));',
    '  float pNeg = alandCsmCheb(m.zw, -exp(-c * sc.z));',
    '  float k = u_alandCsmParams.z;',
    '  return clamp((min(pPos, pNeg) - k) / (1.0 - k), 0.0, 1.0);',
    '}',
    '',
    'float alandCsmSample(float layer, vec3 sc, float slabM, float texelM) {',
    //THE BLOCKER SEARCH, AT A FIXED WIDE MIP. The twin of terrain.frag's csmSample, which
    //carries the full argument: estimating the blocker at level 0 meant csmMip's `pLit > 0.99`
    //bail fired for every fragment OUTSIDE the hard core — which is every fragment in the outer
    //half of the penumbra — so that half was drawn at mip 0 and came out knife-sharp, ringed
    //where the mip flipped between neighbours. A FIXED search mip cannot feed on its own
    //softness the way a varying one can; it is PCSS's search region, for one textureLod.
    '  float searchLod = u_alandCsmSoften.y;',
    '  vec4 mS = textureLod(u_alandCsmArray, vec3(sc.xy, layer), searchLod);',
    '  float lod = alandCsmLodFor(mS, sc, slabM, texelM);',
    '  vec4 m = textureLod(u_alandCsmArray, vec3(sc.xy, layer), lod);',
    '  return alandCsmFromMoments(m, sc);',
    '}',
    '',
    //THE HERO CASCADE IS STILL A STANDALONE 2D MAP. It is a different size from the three
    //cascades (it is fitted to one character, not to the camera), and an array texture has
    //one size for all its layers — so it cannot join them without being resized to 4096.
    //Only the two fetches differ; the maths above is shared.
    '#ifdef ALAND_HERO',
    'float alandHeroSample(vec3 sc, float slabM, float texelM) {',
    '  float searchLod = u_alandCsmSoften.y;',
    '  vec4 mS = textureLod(u_alandHeroMap, sc.xy, searchLod);',
    '  float lod = alandCsmLodFor(mS, sc, slabM, texelM);',
    '  vec4 m = textureLod(u_alandHeroMap, sc.xy, lod);',
    '  return alandCsmFromMoments(m, sc);',
    '}',
    '#endif',
    '',
    'bool alandCsmIn(vec3 sc, float margin) {',
    '  return sc.x >= margin && sc.x <= 1.0 - margin',
    '      && sc.y >= margin && sc.y <= 1.0 - margin',
    '      && sc.z >= 0.0 && sc.z <= 1.0;',
    '}',
    '',
    'float alandCsmFade(vec3 sc, float margin) {',
    '  float d = min(min(sc.x - margin, (1.0 - margin) - sc.x),',
    '                min(sc.y - margin, (1.0 - margin) - sc.y));',
    '  return clamp(d / (u_alandCsmParams.w * (0.5 - margin)), 0.0, 1.0);',
    '}',
    '',
    //The ordinary three-cascade walk. Split out of alandObjectSunShadow so the hero cascade can
    //fall back into it at its own edge. ⚠ Untouched by the hero work, and receiver parity
    //(sun-csm.test.js §5) compares alandCsmSample/Cheb/Fade, not this — but keep the two
    //receivers' cascade logic the same shape anyway; a future 4th cascade belongs in BOTH.
    'float alandCsmCascades(vec3 wpos) {',
    '  vec3 sc0 = (u_alandCsmMat0 * vec4(wpos, 1.0)).xyz;',
    '  vec3 sc1 = (u_alandCsmMat1 * vec4(wpos, 1.0)).xyz;',
    '  vec3 sc2 = (u_alandCsmMat2 * vec4(wpos, 1.0)).xyz;',
    //⚠⚠ THE HERO IS A CASTER IN THESE CASCADES TOO, and he has to be — that is where his shadow
    //ON THE GROUND comes from. So for a fragment on his own body the cascade lookup already
    //answers "does his clothing shadow this", in the blocky 0.39 cm form the hero cascade exists
    //to replace. Combining the two naively re-applies it: multiplying keeps the acne (and
    //darkens it), while letting the hero map REPLACE the cascades loses every real shadow cast
    //onto him — a tree, a wall, the side of a house — because none of that renders into his box.
    //
    //So neither. Push HIS cascade comparison depth toward the light by his own half-thickness:
    //he stops occluding himself here, while anything further away than that still does. The two
    //terms then multiply cleanly, each answering a question the other cannot.
    //⚠ The cost is that an occluder closer to him than u_alandHeroSelfBias metres stops
    //shadowing him. At half his height that is something he is touching.
    '#ifdef ALAND_HERO',
    '  if (u_alandHeroOn > 0.5) {',
    '    sc0.z -= u_alandHeroSelfBias / max(u_alandCsmSlab.x, 1e-4);',
    '    sc1.z -= u_alandHeroSelfBias / max(u_alandCsmSlab.y, 1e-4);',
    '    sc2.z -= u_alandHeroSelfBias / max(u_alandCsmSlab.z, 1e-4);',
    '  }',
    '#endif',
    '  float m0 = u_alandCsmBlur / u_alandCsmSize.x;',
    '  float m1 = u_alandCsmBlur / u_alandCsmSize.y;',
    '  float m2 = u_alandCsmBlur / u_alandCsmSize.z;',
    '  if (alandCsmIn(sc0, m0)) {',
    '    float s0 = alandCsmSample(0.0, sc0, u_alandCsmSlab.x, u_alandCsmTexel.x);',
    '    float w = alandCsmFade(sc0, m0);',
    '    if (w >= 1.0) return s0;',
    '    if (alandCsmIn(sc1, m1)) return mix(alandCsmSample(1.0, sc1, u_alandCsmSlab.y, u_alandCsmTexel.y), s0, w);',
    '    return s0;',
    '  }',
    '  if (alandCsmIn(sc1, m1)) {',
    '    float s1 = alandCsmSample(1.0, sc1, u_alandCsmSlab.y, u_alandCsmTexel.y);',
    '    float w = alandCsmFade(sc1, m1);',
    '    if (w >= 1.0) return s1;',
    '    if (alandCsmIn(sc2, m2)) return mix(alandCsmSample(2.0, sc2, u_alandCsmSlab.z, u_alandCsmTexel.z), s1, w);',
    '    return s1;',
    '  }',
    '  if (alandCsmIn(sc2, m2)) {',
    '    float s2 = alandCsmSample(2.0, sc2, u_alandCsmSlab.z, u_alandCsmTexel.z);',
    '    return mix(1.0, s2, alandCsmFade(sc2, m2));',   //past the last cascade, dissolve to lit
    '  }',
    '  return 1.0;',
    '}',
    '',
    //THE HERO CASCADE, TRIED FIRST. It holds only the registered character, so inside its box
    //it is the better answer for him at 4x the texel density — and, far more importantly, it is
    //STABLE: its grid is centred on him rather than on a world lattice, so walking no longer
    //re-quantizes his cloth. See core/csm.DEFAULTS.hero for the measurement.
    //
    //⚠ IT IS NOT A REPLACEMENT FOR THE CASCADES, IT IS A LAYER IN FRONT OF THEM. He must still
    //be shadowed by the world — a wall, a tree, the hill he is standing behind — and none of
    //that renders into his box. So the two MULTIPLY: the hero map answers "does his own clothing
    //shadow this fragment", the cascades answer "does anything else". That is only sound because
    //alandCsmCascades lifts his own body out of the cascade term first — read the note there
    //before changing either half, because the naive version of this silently keeps the acne.
    //MOVER TILES, the twin of terrain.frag's moverShadow (which explains it). Keep them identical.
    'uniform vec4 u_alandMoverInfo;',
    'uniform vec3 u_alandMoverRight;',
    'uniform vec3 u_alandMoverUp;',
    'uniform vec3 u_alandMoverFwd;',
    'uniform vec4 u_alandMoverBox[8];',
    'uniform vec4 u_alandMoverAux[8];',
    '',
    'float alandMoverShadow(vec3 wpos) {',
    '  int n = int(u_alandMoverInfo.x + 0.5);',
    '  if (n == 0) return 1.0;',
    '  vec3 lp = vec3(dot(wpos, u_alandMoverRight), dot(wpos, u_alandMoverUp), dot(wpos, u_alandMoverFwd));',
    '  float lo = u_alandMoverInfo.y;',
    '  float vis = 1.0;',
    '  for (int i = 0; i < 8; i++) {',
    '    if (i >= n) break;',
    '    vec4 b = u_alandMoverBox[i];',
    '    vec2 uv = (lp.xy - b.xy) / (2.0 * b.z) + 0.5;',
    '    float z = (lp.z - b.w) / u_alandMoverAux[i].x;',
    '    if (z < 0.0 || min(uv.x, uv.y) < lo || max(uv.x, uv.y) > 1.0 - lo) continue;',
    '    vec4 m = alandFieldH(FH_MOVER0 + i, uv);',
    '    vis = min(vis, mix(1.0, alandCsmFromMoments(m, vec3(uv, min(z, 1.0))), u_alandMoverAux[i].y));',
    '  }',
    '  return vis;',
    '}',
    '',
    'float alandObjectSunShadow(vec3 wpos) {',
    '  float mover = alandMoverShadow(wpos);',
    '  if (u_alandCsmOn < 0.5) return mover;',
    '  float world = alandCsmCascades(wpos) * mover;',
    '#ifdef ALAND_HERO',
    '  if (u_alandHeroOn > 0.5) {',
    '    vec3 sh = (u_alandHeroMat * vec4(wpos, 1.0)).xyz;',
    '    float mh = u_alandCsmBlur / u_alandHeroSize;',
    '    if (alandCsmIn(sh, mh)) {',
    '      float self = alandHeroSample(sh, u_alandHeroSlab, u_alandHeroTexel);',
    //Fade to 1.0 (no self-shadow) at the box edge rather than cutting: an arm swung past the
    //edge would otherwise pop between "self-shadowed" and "not" on a single frame.
    '      return world * mix(1.0, self, alandCsmFade(sh, mh));',
    '    }',
    '  }',
    '#endif',
    '  return world;',
    '}',
    '',
    'float alandHzSlice(float k, vec2 uv) {',
    '  vec2 sz = u_alandHzAtlas.zw;',
    '  vec2 f = clamp(uv * sz - 0.5, vec2(0.0), sz - 1.0);',   //half-texel interior clamp:
    '  vec2 org = vec2(mod(k, u_alandHzAtlas.x), floor(k / u_alandHzAtlas.x)) * sz;',
    '  return texture2D(u_alandHzTex, (org + f + 0.5) / (u_alandHzAtlas.xy * sz)).r;',
    '}',                                                       //without it, bilinear bleeds
    '',                                                        //into the next azimuth bin
    'float alandHzAngle(vec2 uv, float az) {',
    '  float fb = mod(az, 6.283185307179586) * (u_alandHzK / 6.283185307179586);',
    '  float b0 = min(floor(fb), u_alandHzK - 1.0);',
    '  float b1 = b0 + 1.0 >= u_alandHzK ? 0.0 : b0 + 1.0;',
    '  return mix(alandHzSlice(b0, uv), alandHzSlice(b1, uv), fb - b0);',
    '}',
    '',
    '// HOW MUCH SKY THIS POINT CAN SEE, from the SAME atlas the shadow above reads.',
    '//',
    '// The horizon atlas already stores the skyline ANGLE per azimuth per world XZ, which is',
    '// exactly a sky-visibility measurement — it just has never been read as one. For a wedge',
    '// whose skyline sits at theta, the visible sky runs theta..PI/2, and cosine-weighted that',
    '// is the whole point of a diffuse occlusion term:',
    '//',
    '//     integral(theta..PI/2) cos.sin dtheta / integral(0..PI/2) cos.sin dtheta',
    '//   = 1 - sin^2(theta)  =  cos^2(theta)',
    '//',
    '// so the answer is just the mean of cos^2 over the bins. No bake, no new texture, no new',
    '// uniform — and it is in the same units as the terrain, because it is the same relief.',
    '//',
    '// WHY AN OBJECT NEEDS THIS AT ALL. In shade the sun is gone and ambient is all that is',
    '// left, so whatever occludes the ambient IS the shading. The ground occludes its own with',
    '// the light bake (terrain.frag: skyOcc = skyMultiBounce(lm.a, albedo)) and an ADOPTED',
    '// object gets the equivalent from the probe grid — but a material on the narrow patch has',
    '// neither and takes the full hemisphere everywhere. Standing at the foot of a hill it',
    '// stays as bright as it was in the open while the ground beside it darkens.',
    '//',
    '// ⚠ THIS IS NOT lm.a AND WILL NOT MATCH IT EXACTLY. The bake also counts objects and',
    '// contact occlusion and is multi-bounce compensated; this knows only the terrain skyline.',
    '// It is the part an unadopted material can have for free, not a substitute for adoption.',
    '//',
    '// STRIDED, because sky visibility is a LOW-FREQUENCY quantity — a hill subtends tens of',
    '// degrees, not one bin — so eight samples of twenty-four carry it. The loop bound must be',
    '// a compile-time constant in GLSL ES 1.00, hence the fixed 24 with a break.',
    'float alandHorizonSkyVis(vec2 worldXZ) {',
    '  if (u_alandHzOn < 0.5) return 1.0;',
    '  vec2 uv = (worldXZ - u_alandHzOrigin) / u_alandHzExtent;',
    '  float step = max(1.0, floor(u_alandHzK / 8.0));',
    '  float acc = 0.0, n = 0.0;',
    '  for (int i = 0; i < 24; i++) {',
    '    float k = float(i) * step;',
    '    if (k >= u_alandHzK) break;',
    '    // A peak can see BELOW the horizontal, and a negative skyline means MORE than a',
    '    // hemisphere of sky — which is not a thing. Clamp at 0 or a hilltop reports > 1.',
    '    float c = cos(max(alandHzSlice(k, uv), 0.0));',
    '    acc += c * c;',
    '    n += 1.0;',
    '  }',
    '  return n > 0.0 ? acc / n : 1.0;',
    '}',
    '',
    '// `L` points TOWARD the light, in world space.',
    'float alandHorizonShadow(vec2 worldXZ, vec3 L) {',
    '  if (u_alandHzOn < 0.5) return 1.0;',
    '  vec2 uv = (worldXZ - u_alandHzOrigin) / u_alandHzExtent;',
    '  float az = atan(L.x, L.z);',
    '  float alt = atan(L.y, length(L.xz));',
    '  float s = max(u_alandHzSoft, 1e-4);',
    '  return smoothstep(-s, s, alt - alandHzAngle(uv, az));',
    '}'
  ].join('\n');

  //The injection itself. three's <lights_fragment_begin> evaluates each directional light
  //and accumulates it into reflectedLight immediately, so there is no "after" in which to
  //scale the sun down — the shadow has to go IN, on directLight.color, before RE_Direct
  //consumes it. We therefore expand the stock chunk ourselves and splice one block into its
  //directional loop, right after getDirectionalLightInfo (the one anchor that appears
  //exactly once, and only in that loop).
  //
  //The CSM is applied to light 0 ONLY: the cascades were fitted to a single direction, so
  //feeding a second directional light (a moon) the sun's cascades would paint it with the
  //sun's shadows. The horizon term has no such limit — it is evaluated from whatever
  //direction the light is actually in — so it applies to all of them, exactly as terrain.frag
  //does it.
  function _sunLitChunk(caustics){
    var chunk = THREE.ShaderChunk && THREE.ShaderChunk.lights_fragment_begin;
    var ANCHOR = 'getDirectionalLightInfo( directionalLight, directLight );';
    if(typeof chunk !== 'string' || chunk.indexOf(ANCHOR) === -1){
      //A three version whose chunk we don't recognise: objects keep their real-time lighting
      //and simply don't receive the sun's shadow. Say so — silently losing shadows on every
      //object in the scene is exactly the kind of thing that gets debugged for an afternoon.
      console.warn('[ObjectMaterial] lights_fragment_begin does not look like the r173 chunk — ' +
                   'objects will not receive the sun shadow. Update the anchor in _sunLitChunk().');
      return null;
    }
    return chunk.replace(ANCHOR, [
      ANCHOR,
      '{',
      //directLight.direction is VIEW space (toward the light). viewMatrix's rotation is
      //orthonormal, so its inverse is its transpose — three dots, no matrix inverse. (GLSL
      //ES 1.00 has no transpose(), which is why this is written out.)
      '  mat3 alandVm = mat3(viewMatrix);',
      '  vec3 alandL = normalize(vec3(dot(alandVm[0], directLight.direction),',
      '                               dot(alandVm[1], directLight.direction),',
      '                               dot(alandVm[2], directLight.direction)));',
      '  float alandVis = alandHorizonShadow(vAlandWorldPos.xz, alandL);',
      '  #if UNROLLED_LOOP_INDEX == 0',
      '    alandVis *= alandObjectSunShadow(vAlandWorldPos);',
      //THE SUN'S MAGNITUDE, BUT NOT ITS DIRECTION — the twin of terrain.frag's dlColor
      //substitution, and it must stay a twin. directLight.color arrives carrying
      //a-starry-sky's own tuned intensity, which is a few units against a fixed exposure,
      //while every authored lamp in the scene is already candela and the bake is already lux.
      //
      //BEFORE the shadow multiply, not after: alandVis is a visibility fraction and has to
      //scale whatever the light is actually worth. Assigning after would throw the shadow away.
      '    if (u_alandSunLuxOn > 0.5) directLight.color = u_alandSunLuxRGB;',
      //The water caustics on the sun, under the water for a submerged viewer (1.0 otherwise):
      //the twin of terrain.frag's dlColor *= sunCaustic. After the magnitude, before the shadow.
      caustics ? '    directLight.color *= alandCausticUnder(vAlandWorldPos);' : '',
      '  #endif',
      '  directLight.color *= alandVis;',
      '}'
    ].join('\n'));
  }

  //--- terrain conform -----------------------------------------------------------------
  //Bend the BOTTOM of a placed object onto the ground it stands on: a grass tuft welds to a
  //slope instead of floating on the downhill side and burying on the uphill one, and its tips
  //still keep the shape the artist modelled.
  //
  //ObjectInstancer hands each instance the terrain height at the four corners of the square its
  //footprint covers, RELATIVE to the ground under its own origin (which its transform already
  //dropped it to). So a vertex's displacement is a bilinear read of those four numbers at its own
  //world XZ, faded out over `blendM` metres above the mesh base. Zero cost when off, and nothing
  //to re-upload but two vec4s per instance when the terrain changes.
  //
  //Four numbers, not a height texture: terrain height lives in per-patch CDLOD tiles bound one
  //patch at a time, so there is no global height texture an object shader could sample — and a
  //plane through four corners is finer than a 30 cm tuft can resolve anyway.
  //
  //THIS IS THE ONLY COPY OF THE MATH, ON PURPOSE. Four passes draw a placed object — the lit
  //draw, the sun's EVSM caster (TerrainSunCSM), three's depth/distance materials for placed
  //lights, and the clay viewport override — and every one of them swaps in a different material.
  //Any pass that misses this displaces nothing, and the object's shadow detaches from the object.
  //So the function is WORLD-SPACE and shared: callers that build gl_Position by hand just add the
  //returned metres to world Y, and callers working on three's local-space `transformed` convert
  //once with CONFORM_APPLY below.
  //
  //Guarded by USE_INSTANCING, which three defines from the OBJECT, not the material — so the same
  //material used by a non-instanced mesh (ObjectPreview's thumbnails, the asset browser) compiles
  //all of this out for free.
  var CONFORM_DECL = [
    '#ifdef USE_INSTANCING',
    '  attribute vec4 aAlandConformH;',   // terrain height at (−x,−z) (+x,−z) (−x,+z) (+x,+z)
    '  attribute vec4 aAlandConformP;',   // (on, spanM, blendM, baseOffsetM)
    '#endif'
  ].join('\n');

  var CONFORM_FN = [
    '#ifdef USE_INSTANCING',
    'float alandConformDY(vec4 wp, mat4 m) {',
    //.x is the on flag rather than .w because an unbound instanced attribute reads as the
    //generic default (0,0,0,1) — with the flag in .w that default would mean "on, span 0".
    '  if (aAlandConformP.x < 0.5) return 0.0;',
    '  float baseY  = m[3].y + aAlandConformP.w;',      // the mesh's own base, not its origin
    '  float above  = wp.y - baseY;',
    '  float blend  = 1.0 - smoothstep(0.0, max(aAlandConformP.z, 1e-4), above);',
    '  if (blend <= 0.0) return 0.0;',
    '  vec2  t = clamp((wp.xz - m[3].xz) / aAlandConformP.y + 0.5, 0.0, 1.0);',
    '  float h = mix(mix(aAlandConformH.x, aAlandConformH.y, t.x),',
    '                mix(aAlandConformH.z, aAlandConformH.w, t.x), t.y);',
    '  return h * blend;',
    '}',
    '#endif'
  ].join('\n');

  //Apply the displacement to three's local-space `transformed`.
  //
  //`transformed` is in the mesh's own space and gets projected through modelMatrix·instanceMatrix
  //afterwards, so a world-space +Y offset has to come back through that matrix first — we need
  //M⁻¹·(0,1,0), the local direction that points world-up.
  //
  //M here is rotation × UNIFORM scale, and for those M⁻¹ = Mᵀ/s². Mᵀ·(0,1,0) is just the y
  //component of each column, which is why this is three swizzles and not a matrix inverse:
  //GLSL ES 1.00 has neither inverse() NOR transpose() (both arrived in ES 3.00), and this was
  //written when MeshStandardMaterial compiled as GLSL1. adopt() now compiles objects as GLSL3,
  //so the builtins exist — but the swizzles are exact and cheaper, so they stay.
  var CONFORM_APPLY = [
    '#ifdef USE_INSTANCING',
    '{',
    '  mat4 alandCM = modelMatrix * instanceMatrix;',
    '  float alandDY = alandConformDY(alandCM * vec4(transformed, 1.0), alandCM);',
    '  if (alandDY != 0.0) {',
    '    vec3 alandUpL = vec3(alandCM[0].y, alandCM[1].y, alandCM[2].y);',   // = Mᵀ · (0,1,0)
    '    float alandS2 = dot(alandCM[1].xyz, alandCM[1].xyz);',              // uniform scale ⇒ s² off any column
    '    transformed += alandUpL * (alandDY / max(alandS2, 1e-8));',
    '  }',
    '}',
    '#endif'
  ].join('\n');

  //--- WIND SWAY -------------------------------------------------------------------------
  //
  //One texture fetch, and the whole of the physics is on the other side of it.
  //
  //runtime/shading/WindBendField.js bakes the 16-tap plant-dynamics convolution into a small
  //atlas around the camera each frame, one band per plant height. All this has to do is read
  //the drag vector standing at the plant's BASE and bend the mesh around it. That split is not
  //an optimisation detail: the convolution answers a question about ONE position, so asking it
  //per vertex computes the same number 294 times for a 294-vertex tuft. Measured on a 4090,
  //per-vertex evaluation is the only response mode that ever drops a frame.
  //
  //WHERE THE PLANT'S BASE AND HEIGHT COME FROM, and it needed no import pass. ObjectInstancer
  //already derives `minY` and `spanY` from a Box3 taken AFTER the upAxis correction quaternion,
  //and takes both from LEVEL 0 for every LOD deliberately, so that a LOD swap cannot make an
  //instance hop. Sway inherits that for free: every level bends by the same law about the same
  //base, so a plant cannot visibly jump at a LOD transition. Do NOT reason from config.pivot —
  //greenfield has foliage with pivot 'center' and foliage with pivot 'bottom'.
  //
  //u_alandWindPlant is (minY, spanY, flex, on) in the MESH'S OWN units; the instance's uniform
  //scale is recovered from instanceMatrix the same way CONFORM_APPLY does, so a tuft the
  //scatter dropped at 2.2x is correctly a taller plant that rings more slowly.
  var WIND_DECL = [
    '#define WIND_BANDS 4',
    'uniform sampler2D u_alandWindBend;',
    'uniform vec2  u_alandWindBandOrigin[WIND_BANDS];',
    'uniform vec2  u_alandWindBandInvSize[WIND_BANDS];',
    'uniform float u_alandWindBandBase;',
    'uniform float u_alandWindBandRatio;',
    'uniform float u_alandWindInvRes;',
    'uniform float u_alandWindOn;',
    'uniform vec4  u_alandWindPlant;',
    //(spanXZ, currentOn, currentFlex, 0) in the MESH'S OWN units. Kept as a vec4 so the next
    //per-asset number does not cost another uniform — the underwater current took .y and .z.
    'uniform vec4  u_alandWindPlant2;',
    //The world's current. Per-ASSET opt-in rides u_alandWindPlant2.yz = (on, flex), so the
    //depth twins and the sun caster, which already share that vector by reference, follow it.
    'uniform vec4  u_alandCurrent;',
    'uniform vec4  u_alandCurrent2;',
    //THE SKELETON, from core/plant-skeleton.js, attached per GEOMETRY by ObjectInstancer when
    //the asset has "Branches move separately" ticked. (length, pivotX, pivotY, pivotZ) in the
    //mesh's own space — seg0 is this vertex's own branch, seg1 the branch that carries it.
    //
    //⚠ LENGTH IS IN .x BECAUSE AN UNBOUND ATTRIBUTE READS (0,0,0,1). With it in .w every plant
    //without a skeleton would claim a 1-unit branch pivoted at the origin and flail; in .x the
    //default is 0, which means "no branch" — the safe answer, and the same reasoning as
    //aAlandFadeCut encoding "cut" rather than "keep".
    'attribute vec4 aAlandWindSeg0;',
    'attribute vec4 aAlandWindSeg1;',
    //THE WATER OVER THIS INSTANCE, per instance (ObjectInstancer._writeWaterCache), for the
    //underwater current: (known, depthM above the base, flow vx, vz). Only bound for assets with
    //config.current. Unbound it reads (0,0,0,1) — known = 0, "assume submerged", and the stray
    //w is ignored because the solved flow is only read when known is 1.
    'attribute vec4 aAlandWater;'
  ].join('\n');

  //THE SAME BEND, FOR A PASS THAT BUILDS gl_Position BY HAND.
  //
  //WIND_APPLY above rewrites three's `transformed`, which means converting the world-space delta
  //back into mesh space. A pass that already has a world position — TerrainSunCSM's EVSM caster
  //is the one that matters — wants the world position straight back, so this is the shorter
  //half of the same operation and skips the M^T/s^2 round trip entirely.
  //
  //⚠ IT MUST RUN AFTER CONFORM, exactly as WIND_APPLY does, so a tuft welded onto a slope sways
  //about the ground it is standing on. And it must use the same `wBase` — the INSTANCE origin
  //plus minY, not the conformed position — or the object and its shadow bend about different
  //pivots and separate at the tip, which is worse than a shadow that does not move at all.
  //
  //Safe on any material: with no plant vector the uniform reads w = 0 and nothing bends, the
  //same "the safe default is off" reasoning as aAlandFadeCut and aAlandWindSeg0.x.
  var WIND_CASTER = [
    '#ifdef USE_INSTANCING',
    'vec3 alandWindCaster(vec3 wp, mat4 cm){',
    '  float wS = sqrt(max(dot(cm[1].xyz, cm[1].xyz), 1e-12));',
    '  vec3  wBase = vec3(cm[3].x, cm[3].y + u_alandWindPlant.x * wS, cm[3].z);',
    '  float wH    = u_alandWindPlant.y * wS;',
    //The current first and independently: it needs no baked field, so it must not sit behind
    //u_alandWindOn — a world with wind off still has a sea.
    '  if (u_alandWindPlant2.y > 0.5)',
    '    wp = currentBendW(wp, wBase, wH, u_alandWindPlant2.z, u_alandCurrent, u_alandCurrent2, aAlandWater);',
    '  if (u_alandWindOn <= 0.5 || u_alandWindPlant.w <= 0.5) return wp;',
    '  vec4  wSeg0 = vec4(aAlandWindSeg0.x * wS, (cm * vec4(aAlandWindSeg0.yzw, 1.0)).xyz);',
    '  vec4  wSeg1 = vec4(aAlandWindSeg1.x * wS, (cm * vec4(aAlandWindSeg1.yzw, 1.0)).xyz);',
    '  return windBendPlantW(u_alandWindBend, wp, wBase, wH, wSeg0, wSeg1,',
    '                        u_alandWindPlant.z, u_alandWindBandOrigin, u_alandWindBandInvSize,',
    '                        u_alandWindBandBase, u_alandWindBandRatio, u_alandWindInvRes);',
    '}',
    '#endif'
  ].join('\n');

  //The library itself is read LAZILY, at compile time rather than at module-eval time: it is a
  //generated file (runtime/shading/wind-shaders.js, from src/glsl/wind/wind.glsl) and nothing
  //guarantees its script tag comes before this one. Absent, sway simply never splices in and
  //everything else about the material still works.
  function _windLib(){
    return (ALand.runtime.shaders && ALand.runtime.shaders.windLib) || null;
  }

  //Applied AFTER CONFORM_APPLY, so a tuft welded onto a slope sways about the ground it is
  //actually standing on rather than about where its origin happened to be dropped.
  //Applied AFTER CONFORM_APPLY, so a tuft welded onto a slope sways about the ground it is
  //actually standing on rather than about where its origin happened to be dropped.
  //
  //⚠ IT REPLACES `transformed`, IT DOES NOT ADD TO IT. A plant bends by ROTATING about a pivot,
  //and adding per-vertex displacements is what turned trees into jello — see windBendLocal.
  var WIND_APPLY = [
    '#ifdef USE_INSTANCING',
    '{',
    //Dynamically uniform for the whole draw call, so the branch is free and a rock costs a
    //compare rather than two texture fetches.
    '  if (u_alandWindOn > 0.5 && u_alandWindPlant.w > 0.5) {',
    '    mat4 wCM = modelMatrix * instanceMatrix;',
    '    float wS2 = dot(wCM[1].xyz, wCM[1].xyz);',   // uniform scale squared, off any column
    '    float wS  = sqrt(max(wS2, 1e-12));',
    //M^T's columns, which carry a WORLD direction back into the mesh's own space. Normalised
    //inside windBendPlant, so the scale factor drops out. GLSL ES 1.00 had neither inverse()
    //nor transpose(), and this stays written for the dialect it shares with the caster passes.
    //IN WORLD SPACE, because the instance matrix carries the upAxis correction and each
    //sub-mesh's node transform — so the mesh's own space has no reliable up and no reliable
    //stem, while world space has exactly one of each.
    '    vec3 wWP  = (wCM * vec4(transformed, 1.0)).xyz;',
    '    vec3 wBase = vec3(wCM[3].x, wCM[3].y + u_alandWindPlant.x * wS, wCM[3].z);',
    '    float wH   = u_alandWindPlant.y * wS;',
    //Skeleton pivots come out of the extractor in the mesh's own space; the lengths are metres
    //in that space, so the instance scale converts them.
    '    vec4 wSeg0 = vec4(aAlandWindSeg0.x * wS,',
    '                      (wCM * vec4(aAlandWindSeg0.yzw, 1.0)).xyz);',
    '    vec4 wSeg1 = vec4(aAlandWindSeg1.x * wS,',
    '                      (wCM * vec4(aAlandWindSeg1.yzw, 1.0)).xyz);',
    '    vec3 wBent = windBendPlantW(u_alandWindBend, wWP, wBase, wH, wSeg0, wSeg1,',
    '                                u_alandWindPlant.z,',
    '                                u_alandWindBandOrigin, u_alandWindBandInvSize,',
    '                                u_alandWindBandBase, u_alandWindBandRatio,',
    '                                u_alandWindInvRes);',
    //Back into the mesh's own space. M = R*s means M^-1 = M^T/s^2, and M^T's rows are these
    //three swizzles — GLSL ES 1.00 had neither inverse() nor transpose() and this stays written
    //for the dialect it shares with the caster passes. The delta is an exact rotation's, so
    //adding it reproduces the rotation exactly; it is not a translation model.
    '    vec3 wD = wBent - wWP;',
    '    transformed += vec3(dot(wCM[0].xyz, wD), dot(wCM[1].xyz, wD), dot(wCM[2].xyz, wD))',
    '                   / max(wS2, 1e-8);',
    '  }',
    //THE UNDERWATER CURRENT. Its own gate, NOT behind u_alandWindOn: it is procedural and needs
    //no baked field. Same base, height and mesh-space round trip as the wind above, so the
    //caster (alandWindCaster) and this pass bend about the same pivot and cannot separate.
    '  if (u_alandCurrent2.z > 0.5 && u_alandWindPlant2.y > 0.5 && u_alandWindPlant.y > 0.0) {',
    '    mat4 cCM = modelMatrix * instanceMatrix;',
    '    float cS2 = dot(cCM[1].xyz, cCM[1].xyz);',
    '    float cS  = sqrt(max(cS2, 1e-12));',
    '    vec3 cWP  = (cCM * vec4(transformed, 1.0)).xyz;',
    '    vec3 cBase = vec3(cCM[3].x, cCM[3].y + u_alandWindPlant.x * cS, cCM[3].z);',
    '    vec3 cD = currentBendW(cWP, cBase, u_alandWindPlant.y * cS, u_alandWindPlant2.z,',
    '                           u_alandCurrent, u_alandCurrent2, aAlandWater) - cWP;',
    '    transformed += vec3(dot(cCM[0].xyz, cD), dot(cCM[1].xyz, cD), dot(cCM[2].xyz, cD))',
    '                   / max(cS2, 1e-8);',
    '  }',
    '}',
    '#endif'
  ].join('\n');

  //Patch a shader that displaces three's `transformed`. Idempotent per shader object, and a
  //no-op when the generated library is missing.
  function _injectWind(shader){
    if(!shader || !shader.vertexShader) return;
    if(shader.vertexShader.indexOf('windBendFieldAt') >= 0) return;
    var lib = _windLib();
    if(!lib) return;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', ['#include <common>', WIND_DECL, lib].join('\n'))
      .replace('#include <project_vertex>', [WIND_APPLY, '#include <project_vertex>'].join('\n'));
  }

  //--- keeping a COMPRESSED cutout alive at distance -----------------------------------------
  //prepareCutoutTexture rebuilds a cutout's mip chain on the CPU so coverage survives distance.
  //It cannot for a KTX2/Basis texture: the levels arrive pre-averaged, in a GPU block format, and
  //there is no image to read. Averaged alpha falls under the cut a few levels down, so leaf cards
  //on a far LOD vanish and the branches stay — exactly the "leafless distant trees" report.
  //
  //The shader-side answer (Ben Golus, "Anti-aliased Alpha Test"): scale alpha by the mip level the
  //sampler is about to use, so a texel averaged to 0.3 on level 3 reads back above the cut. The
  //level is estimated from the UV derivatives in texels. With anisotropic filtering the hardware
  //samples near the MINOR axis' level (up to the aniso cap), so estimate from that, floored by
  //major − log2(16) — the major axis alone over-thickens oblique cards.
  //Only for compressed alpha sources (a stable texture property, so the program key is stable):
  //an uncompressed cutout already has coverage-preserving mips, and boosting those would fatten it.
  var MIP_ALPHA_K = '0.25';
  var MIP_ALPHA_FRAGMENT = [
    '#ifdef USE_ALPHATEST',
    '{',
    '#if defined( USE_ALPHAMAP )',
    '  vec2 alandMaUv = vAlphaMapUv * vec2( textureSize( alphaMap, 0 ) );',
    '#elif defined( USE_MAP )',
    '  vec2 alandMaUv = vMapUv * vec2( textureSize( map, 0 ) );',
    '#else',
    '  vec2 alandMaUv = vec2( 0.0 );',
    '#endif',
    '  vec2 alandMaDx = dFdx( alandMaUv ), alandMaDy = dFdy( alandMaUv );',
    '  float alandMaA = dot( alandMaDx, alandMaDx ), alandMaB = dot( alandMaDy, alandMaDy );',
    '  float alandMaLod = max( 0.5 * log2( max( min( alandMaA, alandMaB ), 1e-8 ) ),',
    '                          0.5 * log2( max( max( alandMaA, alandMaB ), 1e-8 ) ) - 4.0 );',
    '  diffuseColor.a *= 1.0 + max( alandMaLod, 0.0 ) * ' + MIP_ALPHA_K + ';',
    '}',
    '#endif'
  ].join('\n');
  function _mipAlphaWanted(m){
    if(!m || !(m.alphaTest > 0)) return false;
    var t = m.alphaMap || m.map;
    return !!(t && t.isCompressedTexture);
  }

  //--- LOD / draw-distance fade --------------------------------------------------------------
  //SCREEN-DOOR FADE, so nothing ever pops. One float per instance says how much of this object to
  //throw away, and a per-pixel dither decides which parts — so an object leaving the draw distance
  //thins out instead of blinking, and a LOD swap dissolves one mesh into the other.
  //
  //THE ENCODING IS "HOW MUCH TO CUT", NOT "HOW MUCH TO KEEP", and that is load-bearing rather than
  //a preference. An unbound instanced attribute reads as the generic default (0,0,0,1) — the same
  //trap CONFORM_FN sidesteps above — so a "keep" attribute would read 0 and DISCARD EVERY FRAGMENT
  //of any instanced mesh that does not bind it. Routes build plain Meshes today, but that is a
  //property of RouteMeshBuilder, not a guarantee, and the failure mode is the whole object gone.
  //With "cut", the default 0.0 means draw everything, which is what a pass that knows nothing
  //about fading should do.
  //
  //The sign carries the other half of a crossfade. During a LOD swap both levels draw, and they
  //must be COMPLEMENTARY — the same dither value, one taking the pixels the other rejects — or
  //the pair either double-darkens where they overlap or leaves holes where neither lands:
  //  cut > 0  (outgoing): discard where dither <  cut
  //  cut < 0  (incoming): discard where dither >= -cut
  //so at the same |cut| the two partition the pixels exactly, and the pair is always fully opaque.
  //⚠ TWO DECLARATIONS, NOT ONE. The attribute exists only in the vertex stage — declaring an
  //`attribute` in a fragment shader is a compile error, so a single shared block spliced into
  //both stages does not build. The fragment gets the varying alone.
  var FADE_VARYING = 'varying float vAlandFadeCut;';
  var FADE_DECL = [
    FADE_VARYING,
    '#ifdef USE_INSTANCING',
    //vec4, not float: .x is the cut; .yzw carry the instance's OWN SKY for adopted objects
    //(SKYVIS_GLSL — packed samples, bottom Y, height). A program that only wants the cut reads .x.
    '  attribute vec4 aAlandFadeCut;',
    '#endif'
  ].join('\n');

  var FADE_VERTEX = [
    '#ifdef USE_INSTANCING',
    '  vAlandFadeCut = aAlandFadeCut.x;',
    '#else',
    '  vAlandFadeCut = 0.0;',
    '#endif'
  ].join('\n');

  //Interleaved gradient noise. A 4×4 Bayer matrix is the other obvious choice and is cheaper, but
  //its 16-pixel tile is plainly visible as a crosshatch on a big smooth surface at 50% cut, which
  //is exactly where a fade spends its time. IGN is a good deal closer to blue noise per pixel and
  //is stable in screen space, so a held camera shows a still pattern rather than a boil.
  //
  //Screen space, deliberately: the dither must not swim across the surface as the object turns,
  //and it must be the SAME value for both halves of a crossfade at the same pixel, which only a
  //fragment-coordinate function guarantees.
  var FADE_FRAGMENT = [
    'if (vAlandFadeCut != 0.0) {',
    '  float alandIGN = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));',
    '  if (vAlandFadeCut > 0.0 ? alandIGN < vAlandFadeCut : alandIGN >= -vAlandFadeCut) discard;',
    '}'
  ].join('\n');

  //Patch any shader that rasterizes faded object geometry. THE SHADOW PASSES NEED THIS TOO: the
  //sun's EVSM caster material, three's depth/distance materials for placed lights and the clay
  //override are all built elsewhere and never go through adopt(), so without this a tree dithers
  //away while its shadow stays whole — a shadow on the ground with nothing standing in it, which
  //is more obviously wrong than the pop the fade was added to remove.
  //Idempotent per shader object, like _injectConform.
  function _injectFade(shader){
    if(!shader || !shader.vertexShader || shader.vertexShader.indexOf('vAlandFadeCut') >= 0) return;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', ['#include <common>', FADE_DECL].join('\n'))
      .replace('#include <project_vertex>', ['#include <project_vertex>', FADE_VERTEX].join('\n'));
    //Into the fragment shader as early as a varying can be read. A discard before lighting saves
    //the whole BRDF on a cut pixel, and the depth/EVSM materials have no lighting to sit in front
    //of anyway — <clipping_planes_fragment> is the first hook every one of them shares.
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', ['#include <common>', FADE_VARYING].join('\n'))
      .replace('#include <clipping_planes_fragment>',
               ['#include <clipping_planes_fragment>', FADE_FRAGMENT].join('\n'));
  }

  //Patch a shader that displaces three's `transformed` (the stock object material, three's
  //depth/distance shadow materials, the clay override). Idempotent per shader object.
  function _injectConform(shader){
    if(!shader || !shader.vertexShader || shader.vertexShader.indexOf('alandConformDY') >= 0) return;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', ['#include <common>', CONFORM_DECL, CONFORM_FN].join('\n'))
      .replace('#include <project_vertex>', [CONFORM_APPLY, '#include <project_vertex>'].join('\n'));
  }

  //(minY, spanY, flex, on) for one asset's material, in the MESH'S OWN units. Off by default:
  //w = 0 means "not a plant", which is the right answer for the great majority of assets and
  //the safe one for anything the instancer has not got to yet.
  function _windPlantOf(m){
    if(!m.userData._alandWindPlant)
      m.userData._alandWindPlant = _v4(0, 0, 1, 0);
    return m.userData._alandWindPlant;
  }

  //(spanXZ, spare, spare, spare), also in the mesh's own units.
  function _windPlant2Of(m){
    if(!m.userData._alandWindPlant2)
      m.userData._alandWindPlant2 = _v4(0, 0, 0, 0);
    return m.userData._alandWindPlant2;
  }

  function _chunks(ext, point){
    if(!ext || !ext.getChunksFor) return '';
    var list = ext.getChunksFor(point) || [];
    if(!list.length) return '';
    return list.map(function(c){
      return '// from: ' + (c.source || 'unknown') + '\n' + c.glsl;
    }).join('\n');
  }

  //--- adoption ------------------------------------------------------------------------

  R.ObjectMaterial = {

    HOOKS: ['objectVertexPrelude', 'objectVertex', 'objectPrelude',
            'objectSurface', 'objectIndirect', 'objectPostLight'],

    uniforms: _bus,

    //The conform GLSL, for the passes that build gl_Position by hand instead of going through
    //three's `transformed` (TerrainSunCSM's EVSM caster is the one that matters). Splice DECL +
    //FN into the declarations and add alandConformDY(worldPos, matrix) straight to world Y.
    CONFORM_DECL: CONFORM_DECL,
    CONFORM_FN: CONFORM_FN,

    //The fade GLSL, for passes that build gl_Position by hand and so cannot take _injectFade's
    //chunk splices (TerrainSunCSM's EVSM caster is the one that matters). DECL goes in the
    //declarations of BOTH stages, VERTEX writes the varying inside main(), FRAGMENT discards.
    FADE_DECL: FADE_DECL,
    FADE_VARYING: FADE_VARYING,
    FADE_VERTEX: FADE_VERTEX,
    FADE_FRAGMENT: FADE_FRAGMENT,

    //The wind GLSL, for the same passes and the same reason as CONFORM_* and FADE_* above — and
    //it was missing for a year while those two were here, which is exactly why greenfield's
    //trees swayed and their shadows did not. Splice DECL + the library into the declarations and
    //call alandWindCaster(worldPos, modelMatrix*instanceMatrix) AFTER the conform lift.
    //
    //⚠ THREE'S customDepthMaterial IS NOT THE SUN. attachWind() below covers three's own depth
    //and distance twins, which serve point and spot lights; the sun's shadow comes from
    //TerrainSunCSM's bespoke EVSM caster material, which builds gl_Position by hand and takes
    //none of the chunk splices. "Shadows sway too" was true of the twins and false of the one
    //you actually see under a tree.
    WIND_DECL: WIND_DECL,
    WIND_CASTER: WIND_CASTER,
    windLib: function(){ return _windLib(); },

    //Get-or-create a material's plant vectors, so a pass that cannot call setWindPlant can still
    //hold the SAME Vector4s by reference and follow them as the inspector mutates them.
    //windPlant2Of is (spanXZ, currentOn, currentFlex, 0). .x is still unread by any shader body
    //(do not assume from the name that leafiness is implemented); .y/.z drive currentBendW.
    windPlantOf:  function(material){ return material ? _windPlantOf(material)  : _v4(0, 0, 1, 0); },
    windPlant2Of: function(material){ return material ? _windPlant2Of(material) : _v4(0, 0, 0, 0); },

    //Bolt the screen-door fade onto a material we did NOT adopt — the sun's EVSM caster material
    //is the one that matters, since it decides whether a faded object still casts a whole shadow.
    //Safe on any material: with no aAlandFadeCut bound the cut reads 0 and nothing is discarded.
    attachFade: function(material){
      if(!material || material.userData._alandFade) return material;
      material.userData._alandFade = true;
      var prev = material.onBeforeCompile;
      material.onBeforeCompile = function(shader, renderer){
        if(prev) prev.call(this, shader, renderer);
        _injectFade(shader);
      };
      var prevKey = material.customProgramCacheKey;
      //Without a distinct key three hands an unpatched material with the same settings the same
      //program — the trap attachConform documents below, and it bites identically here.
      material.customProgramCacheKey = function(){
        return 'aland-fade-' + _generation + (prevKey ? '-' + prevKey.call(this) : '');
      };
      material.needsUpdate = true;
      return material;
    },


    //Bolt conform onto a material we did NOT adopt — three's depth/distance shadow materials and
    //the clay viewport override. They must displace identically to the lit draw or the object and
    //its shadow (or the object and its clay silhouette) come apart.
    //Tell a material's plants how tall they are. `minY`/`spanY` are ObjectInstancer's, in the
    //mesh's own units and taken from LEVEL 0 for every LOD; `flex` is config.windFlex.
    //
    //Mutates the vector IN PLACE rather than replacing it, so a material that has already
    //compiled picks the change up on the next frame with no recompile — which is what lets the
    //inspector's Flexibility slider and its Sways-in-wind toggle apply live.
    setWindPlant: function(material, minY, spanY, flex, on, spanXZ){
      if(Array.isArray(material)){
        for(var i = 0; i < material.length; i++)
          this.setWindPlant(material[i], minY, spanY, flex, on, spanXZ);
        return material;
      }
      if(!material) return material;
      var v = _windPlantOf(material);
      v.set(minY || 0, spanY || 0, flex == null ? 1 : flex,
            (on && spanY > 0) ? 1 : 0);
      //spanXZ is what turns "how far is this vertex from the stem" into a 0..1 leafiness, and
      //so it is what decides whether a tree's crown flutters independently of its trunk.
      //.x only: .y/.z belong to setCurrentPlant and must survive a wind edit.
      _windPlant2Of(material).x = spanXZ || 0;
      return material;
    },

    //UNDERWATER SWAY for one asset's material: (on, flex) into u_alandWindPlant2.yz. Mutated in
    //place for the same reason as setWindPlant — the inspector toggle applies live, and the
    //shadow twins holding this vector by reference follow it. Uses the minY/spanY setWindPlant
    //already wrote, so call it after setWindPlant (ObjectInstancer._windPlant does both).
    setCurrentPlant: function(material, on, flex){
      if(Array.isArray(material)){
        for(var i = 0; i < material.length; i++) this.setCurrentPlant(material[i], on, flex);
        return material;
      }
      if(!material) return material;
      var v = _windPlant2Of(material);
      v.y = on ? 1 : 0;
      v.z = (flex == null || !(flex >= 0)) ? 1 : +flex;
      return material;
    },

    //Bolt sway onto a material we did NOT adopt — three's depth/distance shadow twins are the
    //ones that matter. Without this an object moves and its shadow does not, which is exactly
    //the bug ObjectInstancer._shadowMaterials exists to record for the conform case.
    //
    //Takes the SOURCE material so the twin shares its plant vector by reference: one
    //setWindPlant then reaches the object and its shadow together, and they cannot drift.
    attachWind: function(material, src){
      if(!material || material.userData._alandWind) return material;
      material.userData._alandWind = true;
      if(src){
        material.userData._alandWindPlant  = _windPlantOf(src);
        material.userData._alandWindPlant2 = _windPlant2Of(src);
      }
      var prev = material.onBeforeCompile;
      var self = this;
      material.onBeforeCompile = function(shader, renderer){
        if(prev) prev.call(this, shader, renderer);
        var kk;
        for(kk in _bus) shader.uniforms[kk] = _bus[kk];
        shader.uniforms.u_alandWindPlant  = { value: _windPlantOf(material) };
        shader.uniforms.u_alandWindPlant2 = { value: _windPlant2Of(material) };
        _injectWind(shader);
      };
      //Composed with attachConform's key, which runs first for the same materials. Without a
      //distinct key three hands every MeshDepthMaterial with the same settings one program and
      //an unpatched one can win the race for the shared entry.
      material.customProgramCacheKey = function(){ return 'aland-conform-' + _generation + '-wind'; };
      material.needsUpdate = true;
      return material;
    },

    attachConform: function(material){
      if(!material || material.userData._alandConform) return material;
      material.userData._alandConform = true;
      var prev = material.onBeforeCompile;
      material.onBeforeCompile = function(shader, renderer){
        if(prev) prev.call(this, shader, renderer);
        _injectConform(shader);
        //The same meshes, the same instance buffers: a pass that displaces with us has to fade
        //with us too, or a conformed tree's shadow outlives the tree.
        _injectFade(shader);
      };
      //Without a distinct cache key three hands every MeshDepthMaterial with the same settings
      //the same program, and an unpatched one would win the race for the shared entry.
      material.customProgramCacheKey = function(){ return 'aland-conform-' + _generation; };
      material.needsUpdate = true;
      return material;
    },

    //Add (or replace) a shared uniform visible to every adopted material's chunks.
    //Returns the uniform object so the caller can keep writing `.value`.
    addUniform: function(name, value){
      if(!_extraUniforms[name]) _extraUniforms[name] = {value: value};
      else _extraUniforms[name].value = value;
      //Already-adopted materials need the new uniform spliced in too.
      for(var i = 0; i < _adopted.length; i++){
        var s = _adopted[i].userData._alandShader;
        if(s && !s.uniforms[name]) s.uniforms[name] = _extraUniforms[name];
      }
      return _extraUniforms[name];
    },

    //Compile the water caustics into every adopted material, once (see _causticsArmed).
    //TerrainMaterial.setCaustics calls this on the first valid hand-over. Returns whether armed.
    armCaustics: function(){
      if(_causticsArmed) return true;
      if(!_causticSpan()) return false;
      if(!ALand.runtime.TerrainMaterial || !ALand.runtime.TerrainMaterial.sharedWaterUniforms) return false;
      _causticsArmed = true;
      this.invalidate();
      //and the third-party materials that asked for them through ensurePhotometry (a visiting avatar)
      for(var pc = 0; pc < _photometryCaustics.length; pc++) _photometryCaustics[pc].needsUpdate = true;
      return true;
    },

    //Tell every adopted material to recompile — call after registering a new GLSL chunk.
    invalidate: function(){
      _generation++;
      for(var i = 0; i < _adopted.length; i++){
        _adopted[i].needsUpdate = true;
      }
    },

    //Build a MeshStandardMaterial out of a non-PBR source (MeshPhongMaterial/MeshLambertMaterial,
    //what FBXLoader/OBJLoader hand back by default) so it can pass adopt()'s PBR gate below.
    //Carries over what actually maps across; there's no source roughness/metalness to read,
    //so those get reasonable flat defaults rather than a guess.
    //A texture slot only carries over if the destination has one — everything a Phong/Lambert
    //source can hold that MeshStandardMaterial also understands. `bumpMap` earns its place at
    //the top of the list: Blender's FBX exporter (and plenty of others) write the NORMAL map
    //into the FBX `Bump` slot, so dropping it loses the normal map on a large fraction of real
    //imports — silently, since the material still renders.
    //
    //`shininess`/`specular`/`reflectivity` are deliberately not mapped: there is no honest
    //Phong→PBR conversion for them, and a wrong guess is worse than the flat default.
    coerceStandard: function(src, mesh){
      var spec = {
        name: src.name,
        map: src.map || null,
        normalMap: src.normalMap || null,
        bumpMap: src.bumpMap || null,
        aoMap: src.aoMap || null,
        roughnessMap: src.roughnessMap || null,
        metalnessMap: src.metalnessMap || null,
        displacementMap: src.displacementMap || null,
        emissiveMap: src.emissiveMap || null,
        alphaMap: src.alphaMap || null,
        transparent: !!src.transparent,
        opacity: (typeof src.opacity === 'number') ? src.opacity : 1,
        side: src.side,
        alphaTest: src.alphaTest || 0,
        flatShading: !!src.flatShading,
        vertexColors: !!src.vertexColors,
        roughness: 1,
        metalness: 0
      };
      //Passing an explicit `undefined` makes three warn "has value of undefined" per key, so
      //optional values are only set when the source actually has them.
      if(src.color) spec.color = src.color.clone();
      if(src.emissive) spec.emissive = src.emissive.clone();
      if(typeof src.bumpScale === 'number') spec.bumpScale = src.bumpScale;
      if(typeof src.displacementScale === 'number') spec.displacementScale = src.displacementScale;
      if(typeof src.emissiveIntensity === 'number') spec.emissiveIntensity = src.emissiveIntensity;
      //NOTE: no `skinning` key. It has been automatic since three r125 and is not a material
      //property any more — passing it warns once per material on every FBX/OBJ import, which
      //is exactly the noise that buries the warnings worth reading. `mesh` is kept in the
      //signature because callers pass it and it costs nothing to accept.
      var std = new THREE.MeshStandardMaterial(spec);
      if(src.normalScale && std.normalScale) std.normalScale.copy(src.normalScale);
      if(src.userData) std.userData = src.userData;
      return std;
    },

    //Walk an imported scene and coerce every mesh material that isn't already PBR into one
    //that is. Called unconditionally on every import (ObjectLibrary._alFinishImportedAsset),
    //including glTF — a no-op there since GLTFLoader already emits MeshStandardMaterial —
    //so FBX/OBJ imports get the same ground-conform/bake pipeline as glTF ones instead of
    //silently falling back to plain built-in lighting (see adopt()'s gate below).
    //
    //MATERIALS ARE ROUTINELY SHARED between meshes, so the coercion is memoized by source and
    //each source disposed exactly once, at the end. Coercing per mesh instead would dispose a
    //shared source on the first mesh and then build a fresh duplicate from the disposed
    //original for every other mesh using it — N materials where the file had 1.
    normalizeScene: function(scene){
      if(!scene) return;
      var self = this;
      var srcs = [], outs = [];
      function coerced(m, mesh){
        var i = srcs.indexOf(m);
        if(i >= 0) return outs[i];
        var std = self.coerceStandard(m, mesh);
        srcs.push(m); outs.push(std);
        return std;
      }
      scene.traverse(function(o){
        if(!o.isMesh || !o.material) return;
        var arr = Array.isArray(o.material);
        var mats = arr ? o.material : [o.material];
        var changed = false;
        var out = mats.map(function(m){
          if(!m || m.isMeshStandardMaterial || m.isMeshPhysicalMaterial) return m;
          changed = true;
          return coerced(m, o);
        });
        if(changed) o.material = arr ? out : out[0];
      });
      for(var i = 0; i < srcs.length; i++){ try { srcs[i].dispose(); } catch(e){} }
    },

    //ALPHA-CUT CARDS. Grass, leaves, a chain-link fence: the base-colour texture carries the
    //shape in its alpha channel and the geometry is just quads. Rendered as-is they are solid
    //rectangles, and worse, they CAST solid rectangles.
    //
    //Nothing in an FBX or OBJ says "I am a cutout" — the pack Dante is importing has no opacity
    //map at all, only a BaseColor PNG whose alpha is the blade shape. But the pixels do say it,
    //so read them: if a meaningful share of the base-colour texture is non-opaque, this is a
    //cutout, and we set it up as one.
    //
    //Setting `occlusion = 'foliage'` is the load-bearing part. That is what makes
    //ObjectInstancer._foliageCutout engage, which is what gives leaf-shaped rather than
    //crate-shaped shadows through BOTH shadow paths and what the light bake reads to trace
    //foliage as a medium. Only ever applied when the user has not chosen for themselves.
    autoCutout: function(asset){
      if(!asset || !asset.scene) return false;
      var cfg = asset.config || (asset.config = {});
      if(cfg._autoCutoutDone) return false;
      //A cutout DELETES the faces whose alpha falls below the test, so when this fires it has to
      //leave a trail. There is a manual override for both halves of the decision — `occlusion`
      //('solid' opts out entirely) and `alphaTest` — and without a line in the console naming the
      //asset there is nothing to connect "part of my model is missing" to the knob that fixes it.
      var report = [];
      var policy = ALand.runtime.ObjectLibrary.alphaOf(cfg);
      if(!this.autoCutoutScene(asset.scene, report, policy)) return false;
      cfg._autoCutoutDone = true;
      if(typeof console !== 'undefined' && console.info && report.length){
        console.info('[a-land] ' + (asset.name || asset.id) + ': ' + report.length +
          ' material(s) auto-detected as alpha CUTOUT (alphaTest ' + policy.alphaTest +
          ', double-sided, coverage-preserving mipmaps) — ' + report.join('; ') +
          '. If faces are missing, or foliage looks solid, set Transparency in the object ' +
          'inspector — Auto / Cut-out / Blend / Opaque, plus the cut-off.');
      }
      //Don't override an explicit choice — this only fills in a blank.
      if(cfg.occlusion == null) cfg.occlusion = 'foliage';
      return true;
    },

    //The per-scene half, so an attached LOD level gets the same treatment as its base mesh
    //(an impostor billboard is nothing BUT alpha). Returns true if anything was converted.
    //`report`, if supplied, collects a one-line human description of each conversion for the
    //caller to log — the COUNT lives there, not in the return value, which callers compare
    //against `true` directly.
    //`policy` is ObjectLibrary.alphaOf(cfg) — the user's override, which the heuristic must yield
    //to. Omitted (the LOD-attach and split paths, and the tests) means plain auto-detection, the
    //behaviour this had before the setting existed.
    //
    //  auto    — read the pixels, as documented above.
    //  cutout  — force it: every material carrying an alpha source becomes a cutout, histogram
    //            or no histogram. This is the escape hatch for a mask the sampler can't read
    //            (an atlas whose blades are thinner than the sample grid) and it is why the
    //            heuristic is allowed to be conservative.
    //  blend   — the alpha is TRANSLUCENCY. Never cut; and undo a previous auto-detection,
    //            or changing the setting would do nothing on an already-imported asset.
    //  opaque  — ignore the alpha channel entirely. The junk-4th-channel case, stated by hand.
    autoCutoutScene: function(scene, report, policy){
      if(!scene) return false;
      var hits = 0, self = this;
      scene.traverse(function(o){
        if(!o.isMesh || !o.material) return;
        var mats = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < mats.length; i++){
          if(mats[i] && self.autoCutoutMaterial(mats[i], policy, report, mats[i].name || 'material ' + i)) hits++;
        }
      });
      return hits > 0;
    },

    //One material's half of autoCutoutScene. Also called by ObjectInstancer._foliageCutout at
    //placement, for a compressed texture whose import-time read had no renderer to ask yet.
    //True if it changed anything; `report`, if given, collects a line naming `label`.
    autoCutoutMaterial: function(m, policy, report, label){
      if(!m) return false;
      label = label || m.name || 'material';
      var mode = (policy && policy.mode) || 'auto';
      var at = (policy && policy.alphaTest > 0) ? policy.alphaTest : 0.5;
      //Absent means coverage — same default as ObjectLibrary.alphaOf, restated here because this
      //function is also called with a hand-built policy from the tests.
      var a2c = !(policy && policy.alphaEdge === 'hard');
      if(mode === 'blend' || mode === 'opaque'){
        //Only walk back a cut WE made. A material the asset author shipped with an alphaTest
        //is their decision, not the heuristic's, and this setting is not aimed at it.
        if(m.userData && m.userData._alandCutout){ this.clearCutout(m, mode === 'blend'); return true; }
        //…and walk back an auto-opaque, so Blend really does hand the loader's BLEND back.
        if(mode === 'blend' && m.userData && m.userData._alandAutoOpaque){
          m.transparent = true; m.depthWrite = false; m.userData._alandAutoOpaque = false;
          m.needsUpdate = true;
          return true;
        }
        return false;
      }
      //An alphaTest the ASSET AUTHOR shipped is their decision and is left alone. One WE set
      //is ours to move when the inspector's slider moves — otherwise the cutoff would be
      //write-once and the control would appear dead after the first import.
      var ours = !!(m.userData && m.userData._alandCutout);
      if(m.alphaTest > 0 && !ours) return false;
      //Already exactly this; nothing to report. THE EDGE IS PART OF "EXACTLY THIS" — compare
      //it too, or flipping Antialiased/Hard on its own would land on a material whose
      //alphaTest hasn't moved and get skipped, and the control would look dead.
      if(ours && m.alphaTest === at && !!m.alphaToCoverage === a2c) return false;
      if(mode === 'cutout'){
        if(!m.alphaMap && !m.map) return false;
        this.applyCutout(m, at, a2c);
        if(report) report.push('"' + label + '" (forced by the asset setting)');
        return true;
      }
      var hist = this._alphaHistogram(m.alphaMap || m.map);
      //BLEND IN NAME ONLY. Exporters (the Fab/extractor trees) mark the BARK `alphaMode:
      //BLEND` too, though its alpha is solid. three hands that the transparent pass with no
      //depth write, unsorted inside its InstancedMesh — so a trunk and its own leaves trade
      //places by view angle and whole parts of a tree drop out. Solid alpha + full opacity
      //means it is opaque; say so. Only ever a material that came in transparent, never one
      //the user chose Blend for (that mode returned above).
      if(hist && m.transparent && !(m.opacity < 1) && this.alphaIsSolid(hist)){
        m.transparent = false;
        m.depthWrite = true;
        m.userData = m.userData || {};
        m.userData._alandAutoOpaque = true;
        m.needsUpdate = true;
        if(report) report.push('"' + label + '" (marked BLEND but its alpha is solid — drawn opaque)');
        return true;
      }
      if(!hist || !this.alphaIsCutout(hist)) return false;
      this.applyCutout(m, at, a2c);
      if(report){
        var t = hist.total;
        report.push('"' + label + '" (' +
          Math.round(hist.opaque / t * 100) + '% opaque / ' +
          Math.round(hist.clear / t * 100) + '% clear / ' +
          Math.round(hist.mid / t * 100) + '% soft)');
      }
      return true;
    },

    //PUT A MATERIAL INTO CUTOUT STATE. One definition, because there are two independent entry
    //points — autoCutoutScene above (at import) and ObjectInstancer._foliageCutout (at the
    //moment of placement) — and they used to disagree about two properties:
    //
    //  · autoCutoutScene set `side` but not `shadowSide`, so a leaf card detected at import cast
    //    half its canopy away (three's default shadowSide for a FrontSide material is BackSide).
    //  · _foliageCutout set `shadowSide` but not `side`, so an asset that reached cutout state
    //    only at placement time kept single-sided cards — half the blades vanish when you walk
    //    round them. That is exactly the "bits of the mesh are missing the moment I place it"
    //    symptom, and it is why these two are now one function.
    //
    //DEPTH WRITE IS THE THIRD, AND IT IS THE ONE THAT COST THE MOST TO FIND. Symptom: a bush's
    //leaves are visible against the SKY and gone wherever the terrain is behind them, and whole
    //patches flick back as the camera turns.
    //
    //three's GLTFLoader turns `alphaMode: "BLEND"` — which is how every foliage glTF ships its
    //leaves — into `transparent: true, depthWrite: FALSE`. Blended surfaces must not write depth
    //or they occlude each other, so that is correct for what it was. But a cutout is OPAQUE:
    //flipping `transparent` to false moves the material into the opaque pass, and an opaque
    //material that writes no depth leaves nothing behind for the depth test to compare against.
    //The terrain draws afterwards, passes, and paints straight over the leaves. Against the sky
    //nothing draws afterwards, so there the leaves survive — hence the split, exactly along the
    //skyline. And the opaque pass is distance-SORTED, so which terrain tiles land after the
    //bushes changes as you rotate: that is the "they all pop when I turn" report.
    //
    //So `transparent = false` and `depthWrite = true` are ONE decision, not two, and must never
    //be separated again.
    //
    //ALPHA-TO-COVERAGE IS THE FOURTH PROPERTY, and it is what makes the cut look like an edge
    //rather than a staircase. A cut is a binary test, so on a near-binary mask — the grass
    //atlases are ~94% fully transparent with only a 0.2-0.9% author-antialiased fringe — the
    //silhouette aliases hard and crawls as the camera moves. three answers this natively: with
    //`alphaToCoverage` set it defines ALPHA_TO_COVERAGE, which replaces the discard with
    //
    //    a = smoothstep( alphaTest, alphaTest + fwidth( a ), a );  if ( a == 0.0 ) discard;
    //
    //and enables SAMPLE_ALPHA_TO_COVERAGE, so the fringe is spent on the MSAA samples the
    //framebuffer already has. Three things make this the right answer rather than `blend`:
    //  · the material stays transparent:false / depthWrite:true, so it is still in the OPAQUE
    //    pass and the sort-order problem that makes blended foliage unusable never arises;
    //  · with no MSAA the shader still discards everything at or below alphaTest, which is
    //    byte-for-byte the old behaviour — it degrades to `hard`, it does not break;
    //  · it composes with the coverage-preserving mip chain below rather than replacing it.
    //Not applied to the shadow/depth twins: shadow render targets are not multisampled, so it
    //would buy nothing there and cost a program variant.
    //
    //Idempotent: `_alandCutout` is the latch both callers already test against.
    applyCutout: function(m, alphaTest, alphaToCoverage){
      if(!m) return m;
      m.alphaTest = (alphaTest > 0) ? alphaTest : 0.5;
      m.transparent = false;          //cutouts sort correctly as opaque; blending does not
      m.depthWrite = true;            //…and being opaque MEANS writing depth. See above.
      m.depthTest = true;
      m.side = THREE.DoubleSide;      //a leaf card is seen from both faces…
      m.shadowSide = THREE.DoubleSide;//…and casts from both, or half the canopy drops out
      //Undefined means yes: every caller that predates the setting wants the antialiased edge,
      //and so does every asset imported before it existed.
      m.alphaToCoverage = (alphaToCoverage !== false);
      m.userData = m.userData || {};
      m.userData._alandCutout = true;
      m.userData._alandNoCoverageMips = false;   //clearCutout may have set it; this un-sets it
      m.needsUpdate = true;           //alphaTest/transparent are program keys, not just uniforms
      //Setting alphaTest is only half of making a cutout work — see ensureCutoutMips for the
      //other half, which is what stops the cut eating the whole card at distance and at angle.
      this.ensureCutoutMips(m);
      return m;
    },

    //THE OPPOSITE OF applyCutout, so the inspector's "Blend" and "Opaque" settings can undo an
    //auto-detection rather than only ever adding to it. Deliberately does NOT restore `side`:
    //a two-sided leaf card that the heuristic got right about being two-sided is still two-sided
    //when the user decides it should blend instead of cut.
    clearCutout: function(m, transparent){
      if(!m) return m;
      m.alphaTest = 0;
      m.transparent = !!transparent;
      //Goes with alphaTest. three only reads ALPHA_TO_COVERAGE inside `#ifdef USE_ALPHATEST`, so
      //leaving it latched here is inert — but it would still enable SAMPLE_ALPHA_TO_COVERAGE on a
      //blended material, and it would make the next reader think this material is still a cutout.
      m.alphaToCoverage = false;
      //The other half of the pair applyCutout sets together. A blended surface must NOT write
      //depth (leaves would occlude the leaves behind them and the canopy would tear); an opaque
      //one must. Getting this back the wrong way round reintroduces the bug in mirror image.
      m.depthWrite = !transparent;
      m.userData = m.userData || {};
      m.userData._alandCutout = false;
      //Coverage-preserving mips are wrong for a blended material — there is no cut to preserve
      //coverage against, and the rescale would brighten its falloff. Hand it back to the driver.
      m.userData._alandNoCoverageMips = true;
      m.needsUpdate = true;
      return m;
    },

    //Does this texture's alpha channel carry shape, rather than being uniformly opaque?
    //Sampled from a small downscale — we want "is there meaningful transparency", not an
    //exact count, and a 64² draw of a 2K atlas answers that for a fraction of the cost.
    //Returns false for anything not yet decoded, which is why the FBX path only asks after
    //its LoadingManager has settled.
    textureHasAlpha: function(tex){
      var hist = this._alphaHistogram(tex);
      return hist ? this.alphaIsCutout(hist) : false;
    },

    //The impure half: point-sample the texture's alpha into three buckets. Null when the image
    //isn't decoded yet, when there's no DOM, or when the canvas is tainted — none of which are
    //a reason to fail an import.
    //
    //TWO THINGS HERE ARE LOAD-BEARING, and both exist because the decision below reads SHAPE out
    //of the histogram, not just "is there transparency":
    //
    //  · imageSmoothingEnabled = false. A smoothed downscale of a 2K blade mask to a thumbnail
    //    turns nearly every texel into a blend of blade and gap — the alpha comes back as one
    //    big mid-tone smear, and a mask becomes indistinguishable from a gradient. Point sampling
    //    returns a true SUBSAMPLE of the original alpha distribution, so a binary mask still
    //    reads as binary. (The old code only asked "how much is < 250", which the smear happened
    //    not to disturb — that is why this never mattered before.)
    //  · N = 128, not 64. Point sampling can miss thin structures, and grass blades are thin.
    //    16 384 samples is still nothing to draw and gives a sparse card a fair hearing.
    _alphaHistogram: function(tex){
      var img = tex && tex.image;
      if(!img || !img.width || !img.height) return null;
      if(typeof document === 'undefined') return null;
      //A KTX2/Basis texture has no drawable image — `image` is a bare {width, height} and the
      //texels are GPU-format blocks in `mipmaps`. drawImage throws on it, the catch below
      //returned null, and AUTO QUIETLY DID NOTHING: every glTF BLEND leaf in an extractor GLB
      //stayed transparent:true / depthWrite:false, unsorted inside its InstancedMesh, so far
      //canopies painted over near ones and sub-meshes hid each other by view angle. Ask the GPU,
      //which can decode whatever format the transcoder picked.
      if(tex.isCompressedTexture) return this._alphaHistogramGPU(tex);
      try {
        var N = 128;
        var cv = document.createElement('canvas');
        cv.width = N; cv.height = N;
        var ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0, N, N);
        var d = ctx.getImageData(0, 0, N, N).data;
        var opaque = 0, clear = 0, mid = 0;
        for(var i = 3; i < d.length; i += 4){
          var a = d[i];
          if(a >= 250) opaque++;
          else if(a <= 8) clear++;
          else mid++;
        }
        return { opaque: opaque, clear: clear, mid: mid, total: N * N };
      } catch(e){
        return null;
      }
    },

    //The same point-sampled 128² histogram, for a texture only the GPU can decode. texelFetch at
    //level 0 is a true SUBSAMPLE, exactly like the canvas path with smoothing off — sampling
    //through the mips would hand back the averaged smear the canvas path documents above.
    //Renders into a private 128² RGBA8 target with NoBlending (alpha written as sampled) and
    //restores the renderer's target. Null when there is no renderer yet; the placement path
    //(_foliageCutout) asks again later.
    _alphaHistogramGPU: function(tex){
      var A = typeof AFRAME !== 'undefined' && AFRAME.scenes && AFRAME.scenes[0];
      var r = (A && A.renderer) || null;
      if(!r || !r.capabilities || !r.capabilities.isWebGL2) return null;
      var N = 128;
      try {
        var g = this._histGPU;
        if(!g){
          g = this._histGPU = {
            rt: new THREE.WebGLRenderTarget(N, N, { depthBuffer: false, type: THREE.UnsignedByteType }),
            cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1),
            mat: new THREE.ShaderMaterial({
              glslVersion: THREE.GLSL3,
              uniforms: { u_tex: { value: null } },
              vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
              fragmentShader: [
                'uniform sampler2D u_tex;',
                'out vec4 o;',
                'void main(){',
                '  ivec2 s = textureSize(u_tex, 0);',
                '  ivec2 p = ivec2(floor(gl_FragCoord.xy * vec2(s) / ' + N + '.0));',
                '  o = vec4(0.0, 0.0, 0.0, texelFetch(u_tex, min(p, s - 1), 0).a);',
                '}'
              ].join('\n'),
              blending: THREE.NoBlending, depthTest: false, depthWrite: false
            }),
            px: new Uint8Array(N * N * 4)
          };
          g.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), g.mat);
          g.mesh.frustumCulled = false;
          g.scene = new THREE.Scene();
          g.scene.add(g.mesh);
        }
        g.mat.uniforms.u_tex.value = tex;
        var prevRT = r.getRenderTarget(), prevXr = r.xr && r.xr.enabled;
        if(r.xr) r.xr.enabled = false;
        r.setRenderTarget(g.rt);
        r.render(g.scene, g.cam);
        r.readRenderTargetPixels(g.rt, 0, 0, N, N, g.px);
        r.setRenderTarget(prevRT);
        if(r.xr) r.xr.enabled = prevXr;
        g.mat.uniforms.u_tex.value = null;
        var d = g.px, opaque = 0, clear = 0, mid = 0;
        for(var i = 3; i < d.length; i += 4){
          var a = d[i];
          if(a >= 250) opaque++;
          else if(a <= 8) clear++;
          else mid++;
        }
        return { opaque: opaque, clear: clear, mid: mid, total: N * N };
      } catch(e){
        return null;
      }
    },

    //THE DECISION, pure so it can be pinned from Node. Three tests, and each one exists because
    //getting it wrong DELETES GEOMETRY: a false positive sets alphaTest = 0.5 on a material whose
    //alpha never reaches 0.5, and every face wearing it disappears — silently, and only for that
    //one material, so the model comes back with holes in it rather than missing outright.
    //
    //  clear  > 5%  — there is real transparency at all. The original test in spirit: comfortably
    //                 above JPEG-ish noise and far below any plausible blade mask.
    //  opaque > 2%  — SOMETHING SURVIVES THE CUT. This is the test that was missing. A junk or
    //                 near-empty alpha channel (very common out of TGA/PNG exporters that write a
    //                 garbage 4th channel) is almost uniformly transparent, so `opaque` collapses
    //                 and it is rejected instead of erasing the material. The bar is deliberately
    //                 LOW: a sparse grass card can honestly be 90% gap, and demanding a big opaque
    //                 fraction would throw out exactly the assets this feature exists for. It only
    //                 has to separate "a few blades" from "nothing at all".
    //  mid    < 35% — it is a MASK, not a gradient. A soft falloff is translucency — glass, a
    //                 smoke card, a fading decal — and cutting that at 0.5 destroys it. This test
    //                 only means anything because the histogram point-samples; see above.
    //Solid: under 1% of samples are anything but fully opaque. Pure, like alphaIsCutout.
    alphaIsSolid: function(hist){
      if(!hist || !(hist.total > 0)) return false;
      return (hist.clear + hist.mid) / hist.total < 0.01;
    },

    alphaIsCutout: function(hist){
      if(!hist || !(hist.total > 0)) return false;
      var t = hist.total;
      return (hist.clear / t) > 0.05 && (hist.opaque / t) > 0.02 && (hist.mid / t) < 0.35;
    },

    //--- KEEPING AN ALPHA MASK ALIVE DOWN THE MIP CHAIN ------------------------------------
    //THE BUG THIS EXISTS FOR: a bush renders its branches but not its leaves, and turning the
    //camera makes the leaves pop back in.
    //
    //A leaf card is one quad wearing a texture that is mostly gap. Averaging that texture down a
    //mip level averages its ALPHA too, so a level-0 texel block that was 30% opaque leaf and 70%
    //empty becomes one texel at alpha 0.3 — and `alphaTest = 0.5` discards it. Two more levels
    //and the whole card is below the cut and vanishes completely. The branches survive because
    //their texture is solid, which is exactly the "some parts of the mesh are missing" split.
    //
    //Why turning the camera brings them back: the mip level is chosen from the UV DERIVATIVES,
    //which depend on how obliquely you are looking at the surface, not just how far away it is.
    //Face a card and it samples a fine mip and lives; skew it and the derivative blows up, the
    //GPU jumps two or three levels coarser, and it dies. So the leaves flick in and out on
    //rotation while the trunk never moves — which is precisely what was reported.
    //
    //THE FIX is the one every engine ships (Unity calls it "Mip Maps Preserve Coverage", NVIDIA's
    //texture tools call it alpha coverage): build the mip chain ourselves and, at each level,
    //scale the alpha channel until the FRACTION OF TEXELS THAT SURVIVE THE CUT matches level 0.
    //The mask thins out honestly instead of dissolving. GPU-generated mipmaps cannot do this —
    //they know nothing about alphaTest — which is why it has to happen on the CPU at import.
    //
    //Everything down to prepareCutoutTexture is pure so it can be pinned from Node; only the
    //canvas I/O at the bottom needs a browser.
    //
    //…AND THE SECOND BUG, WHICH IS THE FIRST ONE'S MIRROR IMAGE: with alpha-to-coverage on (the
    //default edge since `alphaEdge` landed), the trees and grass went thin with distance ANYWAY,
    //even though the chain below was doing exactly what it says. The reason is that the quantity
    //it conserves — the COUNT of texels at or above the cut — is the right one for a hard
    //`discard` and the WRONG one for A2C. three replaces the discard with
    //
    //    a = smoothstep( alphaTest, alphaTest + fwidth( a ), a );
    //
    //so what reaches the framebuffer is the smoothstepped alpha, and a texel the boost parks at
    //`cutoff + ε` scores a full 1 for the conserved count and very nearly 0 for the ink actually
    //drawn. Replaying the shipped chain over the real grass atlases at cutoff 0.5:
    //
    //    level (2048² src) │ binary coverage (conserved) │ A2C ink drawn
    //      L0              │ 0.0572                      │ 100%
    //      L3 (256²)       │ 0.0573  ✔                   │  83%
    //      L4 (128²)       │ 0.0572  ✔                   │  64%
    //      L5  (64²)       │ 0.0574  ✔                   │  42%
    //      L6  (32²)       │ 0.0576  ✔                   │  21%
    //      L7+             │ 0.0586  ✔                   │  ~0
    //
    //L5–L7 of a 2048² card is precisely the "from a distance" band. So the chain now conserves
    //A2C INK when the material's edge is `coverage`, and the old count when it is `hard`. Both
    //targets are read off level 0; see coverageScaleAA for the cap that keeps this honest.

    //How far the silhouette may grow while the ink is being restored. Conserving ink means
    //multiplying the fringe up, which fattens the blade as well as darkening it — unbounded, a
    //distant grass tuft reaches 3× its close-up footprint by L7 and reads as a green lozenge.
    //Measured with this cap: sparse grass keeps 100% of its ink through L5 and 50-65% beyond,
    //against 21%/0% uncapped-and-unfixed; dense leaf/clover atlases hit 100% at every level and
    //never reach the cap at all (1.0-1.5× growth).
    MAX_SILHOUETTE_INFLATE: 1.75,

    //How many texels of a level the A2C search looks at before it starts sampling. See
    //alphaCoverageAA. Measured on a 2048² grass mask, the whole chain: 77 ms for the hard cut,
    //~300 ms for the coverage one unsampled, ~250 with this. It is worth having — the inspector's
    //cut-off slider rebuilds the chain on every commit — but the coverage chain is inherently the
    //dearer of the two, and this is the one texture size where that is felt.
    SEARCH_SAMPLE_BUDGET: 250000,

    //What share of these texels would be DRAWN at this cutoff, if alpha were multiplied by `scale`?
    //This is the quantity being conserved down the chain FOR A HARD CUT. See alphaCoverageAA for
    //the alpha-to-coverage twin.
    alphaCoverage: function(data, cutoff, scale){
      if(!data || !data.length) return 0;
      var k = (scale != null) ? scale : 1;
      var n = 0, hit = 0;
      for(var i = 3; i < data.length; i += 4){
        n++;
        if(data[i] * k >= cutoff) hit++;
      }
      return n ? hit / n : 0;
    },

    //The multiplier that makes this level cover as much as level 0 did. Coverage is monotone
    //non-decreasing in `scale` (raising every alpha can only push more texels over the line), so a
    //bisection is exact to the precision we need and needs no derivative.
    //
    //The search is bounded rather than open: a level whose alpha has collapsed so far that even
    //8× cannot restore coverage is a card that has genuinely stopped existing at that size, and
    //multiplying harder would only turn its faint fringe into a solid blob.
    //NEVER BELOW 1. Correcting a level DOWNWARDS would erode a mask that is already covering
    //enough, and for a solid texture — bark, masonry, every opaque thing in the library — the
    //"smallest scale that still covers everything" is about 0.5, which would take a fully opaque
    //texture down to exactly the cut and make it flicker. Only ever thicken, never thin.
    //
    //`hi` is returned rather than the midpoint because `hi` is the invariant side of the
    //bisection: it is always a scale KNOWN to meet the target, where the midpoint may sit a
    //hair under it and restore nothing.
    coverageScale: function(data, cutoff, target){
      if(!(target > 0)) return 1;
      if(this.alphaCoverage(data, cutoff, 1) >= target) return 1;
      var lo = 1, hi = 8;
      if(this.alphaCoverage(data, cutoff, hi) < target) return hi;
      for(var it = 0; it < 20; it++){
        var mid = 0.5 * (lo + hi);
        if(this.alphaCoverage(data, cutoff, mid) < target) lo = mid; else hi = mid;
      }
      return hi;
    },

    //The two samples `fwidth` compares each texel against — its right and its lower neighbour, as
    //raw alpha in the same 0-255 units as the data. three's A2C expression is a smoothstep whose
    //width is the screen-space derivative of the sampled alpha, and at the level the GPU is
    //actually sampling one texel is about one pixel, so the texel-to-texel difference IS that
    //derivative. (GLSL's fwidth is a forward difference too, over a 2×2 quad.)
    //
    //THE NEIGHBOURS ARE KEPT RATHER THAN THE DIFFERENCE so the search below can re-use one pass
    //for all ~20 of its bisection steps and still be EXACT. Scaling alpha scales its derivative —
    //`fwidth(a·k) = k·fwidth(a)` — but only until texels saturate: a boosted level clamps at 255,
    //which flattens the gradient wherever it clipped, and a cached `k·grad` keeps a width the
    //level no longer has. Measured, that reaches 0.05 of coverage by k=4 — small, and in the safe
    //direction (it under-reads ink, so the search over-boosts), but there is no reason to accept
    //it when re-clamping three cached samples costs the same as scaling one cached difference.
    //
    //The last row and column difference BACKWARDS, against the neighbour they do have. Comparing
    //them against themselves would give a zero width, i.e. a hard step along two edges of every
    //level, which is exactly what this is here to avoid.
    //`a` comes back alongside them: the search re-reads every texel's own alpha ~40 times, and
    //pulling it out of the interleaved RGBA once turns a strided Uint8ClampedArray read into a
    //sequential Float32Array one for all of those passes. Worth about a third of the search.
    alphaEdgeSamples: function(data, w, h){
      var n = w * h;
      var out = { a: new Float32Array(n), x: new Float32Array(n), y: new Float32Array(n) };
      if(!data || !data.length) return out;
      for(var y = 0; y < h; y++){
        for(var x = 0; x < w; x++){
          var i = y * w + x;
          var xs = (x + 1 < w) ? (x + 1) : (w > 1 ? x - 1 : x);
          var ys = (y + 1 < h) ? (y + 1) : (h > 1 ? y - 1 : y);
          out.a[i] = data[i * 4 + 3];
          out.x[i] = data[(y * w + xs) * 4 + 3];
          out.y[i] = data[(ys * w + x) * 4 + 3];
        }
      }
      return out;
    },

    //THE ALPHA-TO-COVERAGE TWIN OF alphaCoverage: not how many texels survive, but how much ink
    //they actually put on the screen. Evaluates three's own expression per texel —
    //`smoothstep(cutoff, cutoff + fwidth(a), a)` — and averages it. `edges` is alphaEdgeSamples
    //over the SAME level, unscaled; alpha and its neighbours are scaled and clamped here together,
    //which is what the GPU would sample from the level this chain is about to upload.
    //`step` visits every nth texel instead of all of them. The result is a MEAN, so a subset is an
    //estimate of it with a standard error that falls off as 1/√samples — a quarter of a million
    //samples pins it to a few parts in ten thousand, which is far finer than the byte the level is
    //about to be stored in. Only the SEARCH strides; nothing is written from a strided pass.
    alphaCoverageAA: function(data, edges, cutoff, scale, step){
      if(!data || !data.length || !edges) return 0;
      var k = (scale != null) ? scale : 1;
      var st = (step > 1) ? (step | 0) : 1;
      //A flat region has a zero derivative, where GLSL's smoothstep divides by zero and collapses
      //to a step. Any floor this far below one byte level reproduces that.
      var EPS = 0.03;
      var ex = edges.x, ey = edges.y, ea = edges.a;
      var n = ex.length, sum = 0, seen = 0;
      for(var i = 0; i < n; i += st){
        var a = (ea ? ea[i] : data[i * 4 + 3]) * k;   if(a > 255) a = 255;
        var ax = ex[i] * k;            if(ax > 255) ax = 255;
        var ay = ey[i] * k;            if(ay > 255) ay = 255;
        var w = Math.abs(ax - a) + Math.abs(ay - a);
        if(w < EPS) w = EPS;
        var t = (a - cutoff) / w;
        if(t <= 0) t = 0; else if(t >= 1) t = 1; else t = t * t * (3 - 2 * t);
        sum += t;
        seen++;
      }
      return seen ? sum / seen : 0;
    },

    //The multiplier that restores this level's INK to level 0's, without letting the silhouette
    //run away. Two bisections rather than one compound predicate:
    //
    //  · k_ink — the smallest scale whose A2C ink reaches the target. Same shape and same bounds
    //    as coverageScale, and the same three rules: monotone in k, `hi` is the side known to meet
    //    the target, and NEVER below 1 (only ever thicken).
    //  · k_cap — the largest scale whose binary coverage still fits inside maxInflate × level 0's.
    //    Binary coverage is monotone in k too, so this is exact. `lo` is the invariant side here —
    //    it is the one known to FIT — which is the mirror of the search above.
    //
    //…then min() them. A single loop testing `ink < target && bin <= cap` and returning `hi`
    //returns the first INFEASIBLE k instead, which overshoots the cap by a few percent (measured
    //1.91× against a 1.75× cap). Taking the min of two exact searches is what makes the cap hard.
    //
    //AND THEN A FLOOR: never below what the hard cut would have used. The cap is a ceiling on a
    //silhouette that is being deliberately fattened, and on a level small enough that coverage is
    //quantised — a 2×2, a 1×1 — obeying it can mean the only reachable option under the ceiling is
    //ZERO. That is the hole this whole section exists to prevent, and the hard chain has always
    //answered it the other way ("a card fades to a smudge, never to a hole"). So the coverage
    //chain is never thinner than the hard chain at any level, and where the two disagree the cap
    //yields. Nothing new can appear here that the shipped hard path did not already do.
    coverageScaleAA: function(data, edges, cutoff, inkTarget, binTarget, maxInflate){
      if(!(inkTarget > 0)) return 1;
      var lo, hi, mid, it;
      //A pass of the A2C evaluator costs about eight times a pass of the plain count — three
      //arrays instead of a quarter of one — and the search makes sixteen of them. Above the budget
      //it samples instead. The stride is forced ODD so it cannot land on the same columns of a
      //power-of-two-wide level over and over, which would sample a stripe rather than the level.
      var nT = edges && edges.x ? edges.x.length : 0;
      var step = 1;
      if(nT > this.SEARCH_SAMPLE_BUDGET){
        step = Math.ceil(nT / this.SEARCH_SAMPLE_BUDGET);
        if(step % 2 === 0) step++;
      }
      //k_ink.
      var kInk = 8;
      if(this.alphaCoverageAA(data, edges, cutoff, 1, step) >= inkTarget){
        kInk = 1;
      } else if(this.alphaCoverageAA(data, edges, cutoff, 8, step) >= inkTarget){
        lo = 1; hi = 8;
        //14 steps, not the hard search's 20: this evaluator walks three arrays where that one
        //walks a quarter of one, and 7/2^14 is a resolution in k of 0.0004 — three orders below
        //the byte the level is stored in. The extra six steps buy nothing and cost a third of the
        //search on a 2048² import.
        for(it = 0; it < 14; it++){
          mid = 0.5 * (lo + hi);
          if(this.alphaCoverageAA(data, edges, cutoff, mid, step) < inkTarget) lo = mid; else hi = mid;
        }
        kInk = hi;
      }
      //Nothing to restore — the common case for a dense atlas, and for every solid texture in the
      //library. Skip the cap search, but NOT the floor: this must still answer whatever the hard
      //cut would have, or a level whose ink is fine while its texel count has thinned would come
      //back thinner than the shipped chain.
      if(kInk <= 1) return this.coverageScale(data, cutoff, binTarget);
      //k_cap. Measured against `cutoff - 0.5` because the boosted level is STORED as bytes: a
      //texel the float search leaves at 127.6 rounds to 128 on the way into the Uint8ClampedArray
      //and passes a cut this search believed it failed. On a 2×2 level one such texel is 25% of
      //the coverage, which is how a 1.75× cap measured 2.83×. Half a byte level is exactly the
      //rounding, so this predicts what gets stored instead of what was searched.
      var capCut = cutoff - 0.5;
      var ceiling = maxInflate * binTarget;
      var kCap = 8;
      if(this.alphaCoverage(data, capCut, 1) > ceiling){
        kCap = 1;
      } else if(this.alphaCoverage(data, capCut, 8) > ceiling){
        lo = 1; hi = 8;
        for(it = 0; it < 14; it++){
          mid = 0.5 * (lo + hi);
          if(this.alphaCoverage(data, capCut, mid) > ceiling) hi = mid; else lo = mid;
        }
        kCap = lo;
      }
      //The floor: whatever the hard cut would have picked for this level.
      var kHard = this.coverageScale(data, cutoff, binTarget);
      var k = Math.max(kHard, Math.min(kInk, kCap));
      return k > 1 ? k : 1;
    },

    //One 2×2 box step. RGB is averaged WEIGHTED BY ALPHA, which matters as much as the coverage
    //rescale does: foliage atlases store black (or garbage) in their fully-transparent texels, so
    //a plain average drags the colour of every edge texel toward black — and the rescale above
    //then RAISES those texels above the cut, making the dark halo visible. Weighting by alpha
    //means a texel's colour comes only from the parts of it that were actually leaf.
    //(This is the same thing an offline "alpha bleed"/dilation pass buys, done for free here
    //because we are writing the filter anyway.)
    downsampleRGBA: function(src, w, h){
      var w2 = w > 1 ? (w >> 1) : 1, h2 = h > 1 ? (h >> 1) : 1;
      var out = new Uint8ClampedArray(w2 * h2 * 4);
      for(var y = 0; y < h2; y++){
        var y0 = Math.min(y * 2, h - 1), y1 = Math.min(y * 2 + 1, h - 1);
        for(var x = 0; x < w2; x++){
          var x0 = Math.min(x * 2, w - 1), x1 = Math.min(x * 2 + 1, w - 1);
          var i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4,
              i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
          var a00 = src[i00 + 3], a10 = src[i10 + 3], a01 = src[i01 + 3], a11 = src[i11 + 3];
          var aw = a00 + a10 + a01 + a11;
          var o = (y * w2 + x) * 4, c;
          if(aw > 0){
            for(c = 0; c < 3; c++){
              out[o + c] = (src[i00 + c] * a00 + src[i10 + c] * a10 +
                            src[i01 + c] * a01 + src[i11 + c] * a11) / aw;
            }
          } else {
            //Nothing here was opaque at all — no weighting to be had, so fall back to the plain
            //average rather than dividing by zero.
            for(c = 0; c < 3; c++){
              out[o + c] = (src[i00 + c] + src[i10 + c] + src[i01 + c] + src[i11 + c]) * 0.25;
            }
          }
          out[o + 3] = aw * 0.25;
        }
      }
      return { data: out, width: w2, height: h2 };
    },

    //The full chain, levels 1..1×1, each rescaled to level 0's coverage. Level 0 is deliberately
    //NOT included: it is never resampled, so the caller uploads the original image for it and the
    //texture keeps its exact authored pixels at full resolution.
    //
    //`edge` is which coverage is being conserved, and it must match how the material RESOLVES the
    //cut or the chain aims at a quantity the shader never reads (the table at the top of this
    //section is what that costs). 'coverage' — alpha-to-coverage, the default edge — conserves
    //A2C ink under the silhouette cap. Anything else, INCLUDING ABSENT, conserves the surviving
    //texel count exactly as before: the hard-cut path is untouched, byte for byte.
    mipChain: function(data, w, h, cutoff, edge){
      var out = [];
      var aa = (edge === 'coverage');
      var target = this.alphaCoverage(data, cutoff, 1);
      //Both targets come off LEVEL 0, the authored pixels — the ink to restore, and the footprint
      //the cap is a multiple of.
      var inkTarget = aa ? this.alphaCoverageAA(data, this.alphaEdgeSamples(data, w, h), cutoff, 1) : 0;
      var cur = { data: data, width: w, height: h };
      var guard = 0;
      while((cur.width > 1 || cur.height > 1) && guard++ < 24){
        cur = this.downsampleRGBA(cur.data, cur.width, cur.height);
        var lvl = cur;
        if(target > 0){
          var k = aa
            ? this.coverageScaleAA(cur.data, this.alphaEdgeSamples(cur.data, cur.width, cur.height),
                                   cutoff, inkTarget, target, this.MAX_SILHOUETTE_INFLATE)
            : this.coverageScale(cur.data, cutoff, target);
          if(k > 1){
            //ON A COPY. The next level down has to be filtered from the UNBOOSTED alpha: feed it
            //the corrected one and the correction compounds level over level, so a sparse mask
            //inflates into a solid blob three levels down instead of thinning out.
            var d = new Uint8ClampedArray(cur.data);
            for(var i = 3; i < d.length; i += 4) d[i] = d[i] * k;   //Uint8Clamped clamps for us
            lvl = { data: d, width: cur.width, height: cur.height };
          }
        }
        out.push(lvl);
      }
      return out;
    },

    //⚠ UNVERIFIED — MIGHT HELP, MIGHT NOT. KNOWN FIREFOX-ONLY ISSUE, NOT FIXED. Chrome never shows
    //it. On Firefox (seen on a 4090) the grass atlas cards sometimes draw banded — each card
    //sampling the wrong rows of its atlas — in the editor's rotating preview and in baked worlds,
    //and a console `t.needsUpdate = true` healed it. This second upload is an attempt at doing that
    //automatically; it did NOT cure the editor preview, and nobody has confirmed it on a baked
    //page. It is cheap (once per texture per renderer, only for textures with our chain), so it
    //stays until Firefox is fixed or someone proves it does nothing. If you need to rule it out,
    //delete the two ensureCleanUpload call sites (ObjectInstancer._drainWarm, ObjectPreview.setObject).
    //
    //UPLOAD A HAND-BUILT-CHAIN TEXTURE TWICE ON EACH RENDERER, so the copy that gets sampled is the
    //second one. Measured on Firefox + a 4090: the FIRST upload of a texture carrying our
    //mipmaps on a given WebGL context comes out wrong — the grass atlas cards sample the wrong
    //rows of themselves, in the editor's rotating preview and in a baked world, intermittently —
    //and ANY later upload of the same texture on that context is right. `t.needsUpdate = true` in
    //the console healed it; changing the mip upload type (canvases vs ImageData) did not; neither
    //did capping anisotropy (an earlier theory — it only looked that way because that test also
    //re-uploaded). The cause is below three.js, so this works around it instead of explaining it:
    //initTexture() uploads now, needsUpdate marks it dirty, the second initTexture() re-uploads
    //through the update path. Once per (texture, renderer), and only for textures we built a chain
    //for, so ordinary textures never pay it. Other renderers that already hold the texture simply
    //see a newer version and refresh themselves on their next draw.
    ensureCleanUpload: function(renderer, tex){
      if(!renderer || !renderer.initTexture || !tex || !tex.isTexture) return;
      var ud = tex.userData;
      if(!ud || !ud._alandCoverageMips) return;
      var seen = ud._alandCleanOn || (ud._alandCleanOn = []);
      if(seen.indexOf(renderer) >= 0) return;
      seen.push(renderer);
      try {
        renderer.initTexture(tex);
        tex.needsUpdate = true;
        renderer.initTexture(tex);
      } catch(e){ /* it uploads on first draw instead */ }
    },

    //The impure wrapper: read the decoded image once, build the chain, hand it to three as an
    //explicit mipmap array. Latched ON THE TEXTURE (imports share one texture across several
    //materials) and safe to call at any point — it simply answers false when there is nothing
    //decoded to read yet, and the placement path calls it again later.
    prepareCutoutTexture: function(tex, alphaTest, edge){
      if(!tex) return false;
      var ud = tex.userData || (tex.userData = {});
      var want = alphaTest > 0 ? alphaTest : 0.5;
      var wantEdge = (edge === 'coverage') ? 'coverage' : 'hard';
      //Built already AND built against this cutoff AND this edge. The cutoff is the coverage
      //TARGET, so moving the inspector's slider genuinely changes the chain — it is not only where
      //the cut falls up close but how the mask thins out with distance. THE EDGE PICKS WHICH
      //TARGET, so it belongs in the guard for the same reason: without it, flipping
      //Antialiased/Hard would land on a latched chain built for the other one and the control
      //would be half dead — the same trap the autoCutoutScene early-out fell into.
      //Rebuilding is safe because `tex.image` is never overwritten: level 0 is always the original
      //decoded image.
      if(ud._alandCoverageMips && Math.abs((ud._alandCoverageCutoff || 0.5) - want) < 0.02 &&
         (ud._alandCoverageEdge || 'hard') === wantEdge) return true;
      //COMPRESSED (KTX2/Basis): no image to rebuild a chain from — the shader compensates instead
      //(MIP_ALPHA_FRAGMENT). Anisotropy is still ours to give, and it is half the same bug.
      if(tex.isCompressedTexture){
        if(!ud._alandAnisoSet){
          var MLc = ALand.runtime.MaterialLibrary;
          tex.anisotropy = Math.max(tex.anisotropy || 1, (MLc && MLc._maxAnisotropy) || 8);
          tex.needsUpdate = true;
          ud._alandAnisoSet = true;
        }
        return false;
      }
      var img = tex.image;
      if(!img || !img.width || !img.height) return false;
      if(typeof document === 'undefined' || typeof ImageData === 'undefined') return false;
      //A 4K mask is 16M texels and the chain costs roughly two passes over it. That is tens of
      //milliseconds ONCE, at import, which is fine; beyond that it starts being felt, and a mask
      //that large is not what the cut is failing on anyway.
      if(img.width * img.height > 4096 * 4096) return false;
      try {
        var W = img.width, H = img.height;
        var cv = document.createElement('canvas');
        cv.width = W; cv.height = H;
        var ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        var lvl0 = ctx.getImageData(0, 0, W, H).data;
        var cutoff = Math.round(Math.max(0.01, Math.min(0.99, alphaTest > 0 ? alphaTest : 0.5)) * 255);
        var chain = this.mipChain(lvl0, W, H, cutoff, wantEdge);
        //Level 0 is the ORIGINAL image object, not the canvas we just read through: a canvas
        //round trip is premultiply-lossy, and there is no reason to pay it for the one level
        //that carries the authored detail.
        var mips = [img];
        for(var i = 0; i < chain.length; i++){
          var c = chain[i];
          var mc = document.createElement('canvas');
          mc.width = c.width; mc.height = c.height;
          mc.getContext('2d').putImageData(new ImageData(c.data, c.width, c.height), 0, 0);
          mips.push(mc);
        }
        tex.mipmaps = mips;
        tex.generateMipmaps = false;      //ours, not the driver's — that is the whole point
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        //ANISOTROPY IS THE SECOND HALF OF THE SAME BUG. Coverage-preserving mips stop a card
        //dissolving; anisotropic filtering stops it jumping three levels coarser the moment you
        //look at it obliquely, which is what made the loss camera-angle dependent. Nothing was
        //setting this on object textures at all — the land's materials have had it since
        //MaterialLibrary was written, which is why terrain never showed the problem.
        var ML = ALand.runtime.MaterialLibrary;
        tex.anisotropy = Math.max(tex.anisotropy || 1, (ML && ML._maxAnisotropy) || 8);
        tex.needsUpdate = true;
        ud._alandCoverageMips = true;
        ud._alandCoverageCutoff = cutoff / 255;
        ud._alandCoverageEdge = wantEdge;
        return true;
      } catch(e){
        //A tainted canvas (a texture served cross-origin) is not a reason to fail an import —
        //it just means this asset keeps driver mipmaps and may still thin out.
        return false;
      }
    },

    //Both cutout entry points funnel here, and it is safe to re-run: the work is latched on the
    //texture. Called separately from applyCutout as well, because a material can already BE in
    //cutout state (latched) while its image only decoded afterwards — the FBX path, and any
    //map assigned by hand in the Materials tab.
    ensureCutoutMips: function(m){
      if(!m || m.userData && m.userData._alandNoCoverageMips) return false;
      var at = m.alphaTest > 0 ? m.alphaTest : 0.5;
      //The edge is read off THE MATERIAL, not plumbed down from the policy: `alphaToCoverage` is
      //where every caller has already resolved it, and applyCutout sets it before calling here.
      //One reader, so the chain cannot be built for an edge the shader is not using.
      var edge = m.alphaToCoverage ? 'coverage' : 'hard';
      var done = false;
      if(m.alphaMap) done = this.prepareCutoutTexture(m.alphaMap, at, edge) || done;
      if(m.map) done = this.prepareCutoutTexture(m.map, at, edge) || done;
      return done;
    },

    //--- hand-assigned texture maps ---------------------------------------------
    //An FBX names its maps by the AUTHORING MACHINE's absolute path, so unless the images were
    //picked alongside the mesh there is nothing to resolve — and some maps can never arrive at
    //all: FBX's Phong material has no roughness slot, so a `_Roughness.png` hits FBXLoader's
    //unsupported-type branch and is dropped no matter what the user selects. Assigning maps by
    //hand, after the fact, is therefore not a convenience — for roughness it is the only path.
    //
    //The unit of assignment is the MATERIAL SLOT, not the face: an FBX has already grouped its
    //faces into materials, and splitting them further would mean rebuilding geometry.

    //Every three.js map slot our imports can populate. Used by dropDeadTextures.
    MAP_SLOTS: ['map', 'normalMap', 'bumpMap', 'aoMap', 'roughnessMap', 'metalnessMap',
                'displacementMap', 'emissiveMap', 'alphaMap'],

    //Enumerate a scene's distinct materials, in traverse order, with a STABLE key each.
    //
    //The key has to survive a GLB round trip, because save.js re-exports every FBX/OBJ asset
    //through GLTFExporter and reloads it through GLTFLoader — which mints brand new material
    //objects. `material.uuid` is regenerated by that parse and is useless here. What does
    //survive is `name` and `userData` (the exporter serializes both), so the key is derived
    //once from the name and then STAMPED INTO userData, which makes it self-describing from
    //then on: a reloaded material carries the key it was assigned under.
    //
    //Names are not reliably unique or even present in FBX/OBJ, hence the `slot<i>` fallback
    //for a blank or duplicated name — positional, but deterministic, which is what matters.
    materialSlots: function(scene){
      if(!scene) return [];
      var slots = [], mats = [];
      scene.traverse(function(o){
        if(!o.isMesh || !o.material) return;
        var arr = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < arr.length; i++){
          var m = arr[i];
          if(!m) continue;
          var at = mats.indexOf(m);
          if(at < 0){
            at = mats.length; mats.push(m);
            slots.push({ key: null, name: m.name || '', material: m, meshes: [], tris: 0, has: null });
          }
          var s = slots[at];
          if(o.name && s.meshes.indexOf(o.name) < 0) s.meshes.push(o.name);
          var g = o.geometry, pos = g && g.attributes && g.attributes.position;
          if(pos) s.tris += Math.round(g.index ? (g.index.count / 3) : (pos.count / 3));
        }
      });
      var dupes = {}, i;
      for(i = 0; i < slots.length; i++){ var n = slots[i].name; if(n) dupes[n] = (dupes[n] || 0) + 1; }
      for(i = 0; i < slots.length; i++){
        var s = slots[i], m = s.material;
        if(!m.userData) m.userData = {};
        if(!m.userData.alandMatKey){
          m.userData.alandMatKey = (s.name && dupes[s.name] === 1) ? s.name : ('slot' + i);
        }
        s.key = m.userData.alandMatKey;
        s.has = {
          map: !!m.map, normalMap: !!m.normalMap, aoMap: !!m.aoMap,
          roughnessMap: !!m.roughnessMap, metalnessMap: !!m.metalnessMap, emissiveMap: !!m.emissiveMap
        };
        s.roughness = (typeof m.roughness === 'number') ? m.roughness : 1;
        s.metalness = (typeof m.metalness === 'number') ? m.metalness : 0;
        s.doubleSided = (m.side === THREE.DoubleSide);
      }
      return slots;
    },

    //The map channels the object inspector offers, and where each lands in three.
    //
    //ONE surface map slot, not two. ORM is a single texture read three ways — three takes AO
    //from R, roughness from G and metalness from B — so `aoMap === roughnessMap === metalnessMap`
    //IS what "packed" means, and a standalone greyscale roughness map is just the degenerate
    //case of the same thing (R=G=B, so the green channel reads correctly). Offering a separate
    //"Roughness" row alongside "ORM" asked the user to know which of two identical-looking slots
    //to drop the same file into. Which channels a given map actually supplies is a property of
    //that map (`ormAo`/`ormRough`/`ormMetal`), and whatever it does not supply falls back to a
    //flat slider value.
    TEX_CHANNELS: [
      { key: 'albedo',   label: 'Albedo',   srgb: true  },
      { key: 'normal',   label: 'Normal',   srgb: false },
      { key: 'orm',      label: 'Surface',  srgb: false },
      { key: 'emissive', label: 'Emissive', srgb: true  }
    ],

    //Is this texture a single greyscale channel dressed up as RGB? A packed ORM is colourful by
    //construction (three unrelated masks in R/G/B); an exporter's standalone roughness map is
    //grey everywhere. Used only to pick the DEFAULT channel routing when a map is assigned —
    //the user can always say otherwise, so a wrong guess costs a click, not correctness.
    textureIsGreyscale: function(tex){
      var img = tex && tex.image;
      if(!img || !img.width || typeof document === 'undefined') return false;
      try {
        var N = 32;
        var cv = document.createElement('canvas');
        cv.width = N; cv.height = N;
        var ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, N, N);
        var d = ctx.getImageData(0, 0, N, N).data, coloured = 0;
        for(var i = 0; i < d.length; i += 4){
          //A few units of spread is JPEG ringing or a palette rounding, not three real channels.
          if(Math.abs(d[i] - d[i+1]) > 6 || Math.abs(d[i+1] - d[i+2]) > 6) coloured++;
        }
        return coloured < (N * N * 0.02);
      } catch(e){ return false; }
    },

    //The AO / roughness / metalness maps a material arrived with from its file, recorded on first
    //sight (userData._alandOrmShipped) so a config that later clears a channel can restore it.
    shippedOrm: function(m){
      if(!m) return { ao: null, rough: null, metal: null };
      var ud = m.userData || (m.userData = {});
      if(!ud._alandOrmShipped) ud._alandOrmShipped = { ao: m.aoMap || null, rough: m.roughnessMap || null, metal: m.metalnessMap || null };
      return ud._alandOrmShipped;
    },

    //The channel routing a freshly-assigned surface map should default to.
    defaultOrmChannels: function(tex){
      return this.textureIsGreyscale(tex)
        ? { ormAo: false, ormRough: true, ormMetal: false }   //a lone roughness map
        : { ormAo: true,  ormRough: true, ormMetal: true  };  //a real ORM pack
    },

    //Apply a saved per-material texture/parameter config onto a live scene.
    //
    //`matCfg` is `{ <matKey>: { albedo, normal, orm, roughness, emissive, normalFlipY, tint,
    //roughness#, metalness# } }` — map fields hold a FILENAME, resolved by the caller's
    //`resolve(name) -> THREE.Texture|null`. A channel that is ABSENT is left alone (whatever the
    //file shipped stays); a channel explicitly set to null is CLEARED.
    //
    //Mutating in place is enough to update everything on screen: ObjectInstancer's protos hold
    //`material` by reference and ObjectPreview reparents the same scene, so the viewport, the
    //Configure preview and the thumbnail all read the object we just changed. No re-adopt is
    //needed either — adopt() is idempotent and its injected GLSL is unchanged; only three's own
    //map defines move, which needsUpdate covers.
    applyMaterialConfig: function(scene, matCfg, resolve){
      if(!scene || !matCfg) return 0;
      var SRGB = (typeof THREE !== 'undefined' && THREE.SRGBColorSpace) || 'srgb';
      var LIN  = (typeof THREE !== 'undefined' && THREE.NoColorSpace) || '';
      var slots = this.materialSlots(scene), touched = 0;
      //One decode per file. A file used at two colour spaces (an albedo doubling as an ORM)
      //clones the first texture rather than decoding twice — clone() shares `image`.
      //
      //NO WORK WHEN NOTHING CHANGED. This runs on every slider tick in the Materials tab. It
      //used to make a fresh clone (a new GPU upload, the old one never freed) and set
      //needsUpdate on every texture each call — dragging metalness re-uploaded all of an
      //asset's full-size maps many times a second (the 2026-11-29 crash hunt). The clone is
      //now kept per source texture and colour space, and a texture is re-uploaded only when
      //its colour space actually moves.
      var clones = this._csClones || (this._csClones = new WeakMap());
      var byName = {}, byNameCS = {};
      function tex(name, srgb){
        if(name == null || !resolve) return null;
        var cs = srgb ? SRGB : LIN, ck = name + '|' + cs;
        if(byNameCS[ck]) return byNameCS[ck];
        var base = byName[name];
        var t;
        if(base){
          var per = clones.get(base);
          if(!per){ per = {}; clones.set(base, per); }
          t = per[cs] || (per[cs] = base.clone());
        } else {
          t = resolve(name);
          if(!t) return null;
          byName[name] = t;
        }
        if(t.colorSpace !== cs){ t.colorSpace = cs; t.needsUpdate = true; }
        byNameCS[ck] = t;
        return t;
      }
      //Assign one slot from a channel. An UNRESOLVED name (the file hasn't been fetched, or the
      //fetch failed) leaves the slot untouched rather than nulling it — clearing on a failed
      //resolve would quietly wipe a working map every time a partial texture set loads.
      function put(m, props, name, srgb){
        if(name == null){ for(var j = 0; j < props.length; j++) m[props[j]] = null; return; }
        var t = tex(name, srgb);
        if(!t) return;
        for(var j2 = 0; j2 < props.length; j2++) m[props[j2]] = t;
      }
      for(var i = 0; i < slots.length; i++){
        var s = slots[i], c = matCfg[s.key], m = s.material;
        if(!c) continue;
        //The surface maps THE FILE shipped with, captured once before any config touches them —
        //so the channel switches below can take a shipped map's channel away AND give it back.
        var shipped = this.shippedOrm(m);
        if(c.hasOwnProperty('albedo')) put(m, ['map'], c.albedo, true);
        if(c.hasOwnProperty('normal')) put(m, ['normalMap'], c.normal, false);
        //THE SURFACE MAP, routed per channel. Only the channels this map actually supplies get
        //the texture; the rest are left empty so the flat sliders below take over. A greyscale
        //roughness map routed into metalness would make every blade of grass chrome.
        if(c.hasOwnProperty('orm')){
          var ormT = c.orm == null ? null : tex(c.orm, false);
          if(c.orm == null || ormT){
            m.aoMap        = (ormT && c.ormAo    !== false) ? ormT : null;
            m.roughnessMap = (ormT && c.ormRough !== false) ? ormT : null;
            m.metalnessMap = (ormT && c.ormMetal !== false) ? ormT : null;
          }
        } else if(c.hasOwnProperty('ormAo') || c.hasOwnProperty('ormRough') || c.hasOwnProperty('ormMetal')){
          //⚠ A MAP THE FILE SHIPPED WITH OBEYS THE CHANNEL SWITCHES TOO (David, 2026-11-29: "the
          //slider for metalness doesn't seem to work when I disable that tag"). These switches used
          //to be read only when the surface map was assigned in the editor (`c.orm`). A GLB's own
          //ORM map showed the chips, took the click, and stayed bound: metalness stayed pinned to
          //1 by the factor rule below, and the slider that appeared could not move it.
          m.aoMap        = c.ormAo    === false ? null : shipped.ao;
          m.roughnessMap = c.ormRough === false ? null : shipped.rough;
          m.metalnessMap = c.ormMetal === false ? null : shipped.metal;
        }
        if(c.hasOwnProperty('emissive')){
          put(m, ['emissiveMap'], c.emissive, true);
          //An emissive map multiplies material.emissive, which defaults to BLACK — assigning a
          //glow map and seeing nothing happen is the obvious trap here.
          if(m.emissiveMap && m.emissive && m.emissive.getHex() === 0) m.emissive.setHex(0xffffff);
        }
        //Normal maps authored for DirectX have an inverted green channel; flipping normalScale.y
        //is the cheap fix and is what the terrain material editor already offers.
        if(m.normalMap && m.normalScale){
          m.normalScale.y = Math.abs(m.normalScale.y) * (c.normalFlipY ? -1 : 1);
        }
        //THE FACTOR MULTIPLIES THE MAP. three computes `roughness = roughnessFactor *
        //texel.g`, so a channel that IS coming from the map must have its factor pinned to 1 —
        //leave a stale 0.4 slider behind it and the map is uniformly darkened by it. A channel
        //with no map uses the slider as the flat value, which is the whole point of the slider.
        if(m.roughnessMap) m.roughness = 1;
        else if(typeof c.roughnessValue === 'number') m.roughness = c.roughnessValue;
        if(m.metalnessMap) m.metalness = 1;
        else if(typeof c.metalnessValue === 'number') m.metalness = c.metalnessValue;
        //Cards want both faces. autoCutout already flips a detected cutout to DoubleSide, but
        //a mesh whose alpha lives somewhere it can't read (or that imported before its textures
        //did) needs to be told, and a genuinely solid object needs to be able to say no.
        if(c.sides === 'double') m.side = THREE.DoubleSide;
        else if(c.sides === 'front') m.side = THREE.FrontSide;
        m.needsUpdate = true;
        touched++;
      }
      return touched;
    },

    //A TEXTURE WHOSE IMAGE NEVER ARRIVED SAMPLES BLACK, NOT WHITE. coerceStandard faithfully
    //carries every map slot the source declared, so an FBX pointing at textures that aren't on
    //this machine produces a material holding perfectly valid THREE.Textures with no pixels —
    //and the mesh renders solid black while the import reports healthy triangle counts.
    //Dropping the dead slots leaves a plain lit grey material, which reads as "untextured"
    //instead of "broken" and is something a tint/roughness can then be dialled onto.
    //
    //TIMING: only safe once a format's texture loads have SETTLED. FBX parses synchronously but
    //loads its images over the following frames, so this runs from _alTexturesSettled there, and
    //inline at import for the formats that resolve before handing the scene back.
    dropDeadTextures: function(scene){
      if(!scene) return 0;
      var SLOTS = this.MAP_SLOTS, dropped = 0, seen = [];
      scene.traverse(function(o){
        if(!o.isMesh || !o.material) return;
        var mats = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < mats.length; i++){
          var m = mats[i];
          if(!m || seen.indexOf(m) >= 0) continue;
          seen.push(m);
          var hit = false;
          for(var k = 0; k < SLOTS.length; k++){
            var t = m[SLOTS[k]];
            if(!t || !t.isTexture) continue;
            var img = t.image;
            //A DataTexture carries {data,width,height} rather than an <img>; both count as decoded.
            if(img && (img.width || (img.data && img.data.length))) continue;
            m[SLOTS[k]] = null;   //deliberately NOT disposed: it may be shared, and an
            hit = true; dropped++; //image-less texture holds no GPU resource to release
          }
          if(hit) m.needsUpdate = true;
        }
      });
      return dropped;
    },

    //Adopt one material (or an array of them). Idempotent: adopting twice is a no-op, so
    //the instancer can call it on every rebuild without leaking programs.
    //`ext` is the director's ALand.core.MaterialExtensions instance.
    adopt: function(material, ext){
      if(Array.isArray(material)){
        for(var i = 0; i < material.length; i++) this.adopt(material[i], ext);
        return material;
      }
      var m = material;
      if(!m) return m;
      if(_adoptedSet.has(m)) return m;
      //Only PBR materials have the irradiance/BRDF plumbing our hooks target. A basic or
      //unlit material has no lighting to extend — leave it alone rather than break it.
      if(!m.isMeshStandardMaterial && !m.isMeshPhysicalMaterial) return m;

      _adoptedSet.add(m);
      var self = this;

      //--- GLSL3, AND WHY THIS FILE USED TO ARGUE AGAINST IT -------------------------------
      //Two notes above (PROBE_GLSL, CONFORM_APPLY) say forcing glslVersion onto every object
      //material is "a large blast radius for a small win". That was true when the win was one
      //lerp. It is not what is being bought here: sampler2DArray does not EXIST in GLSL ES
      //1.00, and without it this material cannot read the sun cascades at all — they are one
      //array now (TerrainSunCSM), because three samplers each in two receivers is six texture
      //units out of a WebGL2 guarantee of sixteen. So the choice is GLSL3 or no sun shadows
      //on objects.
      //
      //What makes it survivable is that three prepends the compatibility macros under GLSL3:
      //`#define texture2D texture`, `#define varying in`/`out`, `#define attribute in`, and
      //gl_FragColor -> pc_fragColor. So three's own chunks, our injected GLSL1 chunks, and a
      //sibling's (a-starry-sky's fog, a-water's caustics, spliced in through
      //material-extensions) all compile unchanged. Array SAMPLING is the exception the macros
      //do not cover, which is why the cascade and probe fetches above are written as
      //texture(...) by hand.
      //
      //⚠ ONLY ADOPTED LIT MATERIALS. attachConform/attachFade patch three's depth and distance
      //materials and the clay override without adopting them; those never read an array, so
      //they stay GLSL1 and their programs are unaffected.
      //
      //⚠ BROWSER-VERIFY THIS with a-water and a-starry-sky both loaded. A node suite proves
      //the law, never the plumbing, and the plumbing here is three sibling repos' injected
      //strings.
      m.glslVersion = THREE.GLSL3;

      //A sibling that loads AFTER this material compiled would otherwise never get its
      //chunks in — the shader was built from an extension registry that didn't have them
      //yet. Subscribing means a late a-water/a-starry-sky registration forces a recompile
      //instead of silently doing nothing. Subscribe once per registry, not per material.
      if(ext && ext.onChange && !ext._alandObjectHooked){
        ext._alandObjectHooked = true;
        ext.onChange(function(){ self.invalidate(); });
      }

      var prevOBC = m.onBeforeCompile;
      m.onBeforeCompile = function(shader, renderer){
        if(prevOBC) prevOBC.call(this, shader, renderer);

        //Splice the shared bus + extension uniforms in by REFERENCE.
        var k;
        for(k in _bus) shader.uniforms[k] = _bus[k];
        //…and the ONE uniform that is per material rather than per world. (minY, spanY, flex,
        //on) describes this ASSET's plant, so it cannot ride the shared bus. It is created here
        //if setWindPlant() has not run yet, and MUTATED IN PLACE afterwards — the shader holds
        //the vector by reference, so a later setWindPlant reaches an already-compiled material
        //without a recompile, which is what makes the inspector's Flexibility slider live.
        shader.uniforms.u_alandWindPlant  = { value: _windPlantOf(m) };
        shader.uniforms.u_alandWindPlant2 = { value: _windPlant2Of(m) };
        for(k in _extraUniforms) shader.uniforms[k] = _extraUniforms[k];
        //The water caustics' uniforms: TerrainMaterial's own objects, so one setCaustics /
        //setWaterField write reaches terrain and objects alike.
        var causticsOn = _causticsArmed && !!_causticSpan();
        if(causticsOn){
          var W = ALand.runtime.TerrainMaterial.sharedWaterUniforms();
          for(k in W.caustics) shader.uniforms[k] = W.caustics[k];
          shader.uniforms.u_waterFieldCenter    = W.field.u_waterFieldCenter;
          shader.uniforms.u_waterFieldHalfWidth = W.field.u_waterFieldHalfWidth;
          shader.uniforms.u_waterFieldOn        = W.field.u_waterFieldOn;
        }
        m.userData._alandShader = shader;
        if(_mipAlphaWanted(m)){
          shader.fragmentShader = shader.fragmentShader.replace('#include <alphatest_fragment>',
            MIP_ALPHA_FRAGMENT + '\n#include <alphatest_fragment>');
        }

        _shareSamplers(shader, m, true);

        //--- the GLSL3 output shim -------------------------------------------------
        //⚠⚠ THREE DOES NOT SUPPLY pc_fragColor WHEN glslVersion IS SET EXPLICITLY. Its GLSL3
        //prefix hands us `#define varying in`, `#define texture2D texture` and the rest, but
        //it deliberately withholds
        //    out highp vec4 pc_fragColor;
        //    #define gl_FragColor pc_fragColor
        //on the explicit path, because a hand-written GLSL3 ShaderMaterial is expected to
        //declare its own output (terrain.frag does: `out vec4 fragColor`). We are not that
        //case: this is three's OWN MeshStandardMaterial source, and its opaque_fragment chunk
        //writes gl_FragColor. Without the shim the whole material fails to compile with
        //"'gl_FragColor' : undeclared identifier" — which is precisely the blast radius the
        //notes above warned about, and precisely why check-shader-compiles.mjs builds an
        //adopted material rather than trusting that it works.
        //
        //This is three's own shim, verbatim, restored on the path that skips it.
        shader.fragmentShader = [
          'out highp vec4 pc_fragColor;',
          '#define gl_FragColor pc_fragColor',
          ''
        ].join('\n') + shader.fragmentShader;

        //--- vertex ---------------------------------------------------------------
        //World position + world normal varyings: our chunks (and the probe fetch) are all
        //world-space, while three's own varyings are view-space.
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', [
            '#include <common>',
            'varying vec3 vAlandWorldPos;',
            'varying vec3 vAlandWorldNormal;',
            SKY_VARYINGS,
            'uniform float u_alandTime;',
            //Terrain conform is a-land's own, so it goes in ahead of the sibling chunks — and
            //ahead of the objectVertex hook, so a sibling's wind sway sways the conformed base.
            CONFORM_DECL,
            CONFORM_FN,
            //Wind is a-land's own too, so it goes in with conform and ahead of the siblings.
            //The library is read here rather than captured at module load: wind-shaders.js is
            //generated and its script tag is not guaranteed to precede this file's.
            _windLib() ? WIND_DECL : '',
            _windLib() || '',
            _chunks(ext, 'objectVertexPrelude')
          ].join('\n'))
          //project_vertex runs AFTER begin_vertex/skinning/morph/instancing have finished
          //writing `transformed`, so this is the last honest world position — and the one
          //an instanced mesh actually renders at (modelMatrix alone would miss the
          //per-instance matrix).
          .replace('#include <project_vertex>', [
            //objectVertex displaces `transformed` in LOCAL space, before it is projected.
            CONFORM_APPLY,
            //AFTER conform, so a tuft welded onto a slope sways about the ground it stands on;
            //BEFORE the sibling hook, for the same reason conform is.
            _windLib() ? WIND_APPLY : '',
            _chunks(ext, 'objectVertex'),
            '#include <project_vertex>',
            '#ifdef USE_INSTANCING',
            '  vAlandWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;',
            '  vAlandWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);',
            '#else',
            '  vAlandWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
            '  vAlandWorldNormal = normalize(mat3(modelMatrix) * objectNormal);',
            '#endif',
            SKY_VERTEX
          ].join('\n'));

        //REPAIR a-starry-sky's FOG POSITION FOR INSTANCED MESHES.
        //
        //Its advanced atmospheric fog measures extinction along the view ray with
        //    vFogWorldPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;
        //and the library contains the string `instanceMatrix` exactly ZERO times. Three
        //applies the per-instance matrix to mvPosition inside <project_vertex>; it never
        //touches `transformed`. So on an InstancedMesh — which is how EVERY placed object in
        //a-land draws — that line returns the same world position for every instance, near
        //the world origin, and the fog measures the distance from the camera to the ORIGIN
        //instead of to the object.
        //
        //On an a-land world (origin is a CORNER, not the centre) that is kilometres of
        //phantom distance: at a camera 4.2 km out with distanceMultiplier 100 the extinction
        //term collapses to zero and every object — the tree at your feet as readily as the
        //far ridge — is replaced wholesale by the in-scatter colour. Terrain escapes it only
        //because it is not instanced (terrain.vert sets transformed = v_worldPos at identity
        //modelMatrix), which is exactly why fog looked like it applied to one and not the other.
        //
        //vAlandWorldPos above is the instance-aware world position the sibling could not
        //compute, so hand it over. Guarded on the chunk actually being a-starry-sky's: with
        //stock fog there is no such varying and referencing it would fail to compile.
        if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.starryFogActive()){
          shader.vertexShader = shader.vertexShader.replace('#include <fog_vertex>', [
            '#include <fog_vertex>',
            '#ifdef USE_FOG',
            '  vFogWorldPosition = vAlandWorldPos;',
            '#endif'
          ].join('\n'));
        }

        //LOD / draw-distance fade. Spliced through the same helper the shadow passes use, so the
        //lit draw and every depth pass cut exactly the same pixels.
        _injectFade(shader);

        //--- fragment -------------------------------------------------------------
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', [
            '#include <common>',
            'varying vec3 vAlandWorldPos;',
            'varying vec3 vAlandWorldNormal;',
            SKY_VARYINGS,
            'uniform float u_alandTime;',
            _fieldGlsl(),
            PROBE_GLSL,
            GROUND_GLSL,
            PRINT_GLSL,
            SUN_GLSL,
            SKYVIS_GLSL,
            causticsOn ? _causticSpan() : '',
            causticsOn ? OBJ_CAUSTIC_LOOKUPS : '',
            _chunks(ext, 'objectPrelude')
          ].join('\n'));

        //Wet footprints (PRINT_GLSL): after the roughness map, so the gloss lands on the final
        //roughness; diffuseColor is assembled by then.
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <roughnessmap_fragment>', [
            '#include <roughnessmap_fragment>',
            '{',
            '  float alandPw = alandObjectPrintWet(vAlandWorldPos, normalize(vAlandWorldNormal));',
            '  if (alandPw > 0.003) {',
            '    diffuseColor.rgb *= mix(1.0, 0.45, alandPw);',                                     //soaked in: dark...
            '    roughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.35), 0.3 * alandPw);',  //...more than glossy
            '  }',
            '}'
          ].join('\n'));

        //Surface hook: after three has assembled diffuseColor from map/vertex colours.
        var surface = _chunks(ext, 'objectSurface');
        if(surface){
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <roughnessmap_fragment>', [
              '#include <roughnessmap_fragment>',
              surface
            ].join('\n'));
        }

        //Indirect hook: lights_fragment_begin declares `vec3 irradiance` and fills it from
        //the ambient/hemisphere lights; lights_fragment_end then runs it through
        //RE_IndirectDiffuse (BRDF_Lambert = albedo/π). Adding here means our baked probe
        //irradiance gets the SAME physically-correct Lambert response as the sky's — which
        //is exactly what we want, since both are irradiance in lux.
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <lights_fragment_begin>', [
            '#include <lights_fragment_begin>',
            '{',
            //ONE SKY, COUNTED ONCE — the object half of terrain.frag's `analyticSky` rule,
            //and it has to be the same rule or a tree and the ground under it disagree about
            //what the sky is worth.
            //
            //RIGHT HERE IS THE ONLY PLACE THIS WORKS. lights_fragment_begin has just filled
            //`irradiance` from the ambient and hemisphere lights and NOTHING else; our probe
            //and ground-bounce terms are added on the next lines. So this zeroes exactly the
            //analytic sky and nothing of ours. A line earlier and three overwrites it; a line
            //later and we throw away the baked bounce with it.
            //
            //Compile-time gate, not a uniform: USE_ENVMAP is defined precisely when three has
            //an environment to fill iblIrradiance from, which is the condition.
            '  #if defined( USE_ENVMAP ) && defined( RE_IndirectDiffuse )',
            '  irradiance = vec3( 0.0 );',
            '  #endif',
            '  vec3 alandN = normalize(vAlandWorldNormal);',
            '  irradiance += alandProbeIrradiance(vAlandWorldPos, alandN);',
            //Ground bounce rides here for the same reason the probe term does — it is
            //irradiance in lux and wants three's Lambert response, not a hand-rolled one.
            //
            //IT MUST BE HERE AND NOT IN _sunLitChunk's splice, even though that is where the
            //sun is most conveniently in scope: three declares `irradiance` AFTER the direct
            //light loops in lights_fragment_begin, so inside the loop it does not exist yet.
            //Reading directionalLights[0] straight from the uniform array costs nothing and
            //works from out here.
            //
            //LIGHT 0 ONLY. Treating dir light 0 as "the sun" is the convention this file
            //already runs on — _sunLitChunk applies the CSM cascades to index 0 for the same
            //reason. A second directional light (a moon) contributes no ground bounce; at
            //moonlight levels the term would be invisible anyway.
            '  #if NUM_DIR_LIGHTS > 0',
            //directionalLights[].direction is VIEW space and already points TOWARD the light
            //(three computes it as lightPos - targetPos and uses it directly as L). We only
            //rotate it back to world. The transpose() BUILTIN, not three's transposeMat3: r184
            //dropped that helper from <common>, and every program here is GLSL ES 3.00 anyway
            //(WebGL2, and adopt() forces GLSL3), where the builtin always exists.
            '    vec3 alandSunW = normalize(transpose(mat3(viewMatrix)) * directionalLights[0].direction);',
            //Same substituted magnitude the direct term uses — the bounce is that light coming
            //back off the ground, so if the two disagree the fill and the key are lit by
            //different suns.
            '    vec3 alandSunC = directionalLights[0].color;',
            '    if (u_alandSunLuxOn > 0.5) alandSunC = u_alandSunLuxRGB;',
            '    irradiance += alandGroundBounce(vAlandWorldPos, alandSunW, alandSunC);',
            //The sun reflected off the water onto faces that see it from above (0 elsewhere):
            //irradiance in lux, so three's Lambert response is the right one, and it is NOT under
            //this point's own sun shadow (it arrives from below; alandShimmer shadows the water).
            causticsOn ? '    irradiance += alandShimmer(vAlandWorldPos, alandN) * alandSunC;' : '',
            '  #endif',
            _chunks(ext, 'objectIndirect'),
            '}'
          ].join('\n'));

        //THE ENVIRONMENT NOW FEEDS BOTH HALVES, and the zeroing that used to live here is
        //gone. scene.environment normally fills `radiance` (specular, getIBLRadiance) and
        //`iblIrradiance` (diffuse, getIBLIrradiance). We zeroed the second on the premise
        //that "our sky already arrives as a real ambient light" — three folds an AmbientLight
        //into `irradiance`, so counting the dome again would double it.
        //
        //⚠ THAT PREMISE IS FALSE UNDER a-starry-sky, which is the sky this engine is built
        //around: it adds NO AmbientLight at all, only three HemisphereLights at 0.225 (its SH
        //probe). `ambientLightColor` is vec3(0) in a real scene, so the sky's diffuse half was
        //not double-counted, it was DISCARDED — on both paths at once, since terrain.frag
        //carried the identical rule. Measured in the greenfield dist with sun and hemi pinned
        //to zero: the terrain rendered a blue-grey (13.7,16.4,18.5) reflection where a stock
        //MeshStandardMaterial rendered (41.4,70.5,32.7) of its own green. Shiny and dark at
        //once, and this hook is half the reason.
        //
        //THE OVERLAP THAT USED TO LIVE HERE IS GONE. For a while the hemisphere fill and the
        //dome both applied (~0.675 of analytic sky on top of the captured one) — a deliberate,
        //measured over-count, taken because the alternative was relighting a world that had no
        //sun and no horizon shadow and could not afford to lose the light. Both of those ship
        //now, so the over-count stopped paying for anything and became just an over-count.
        //
        //It is resolved the other way round from the old zeroing: the ENVIRONMENT wins and the
        //analytic sky stands down (see the irradiance zero in the indirect hook above, and the
        //matching `analyticSky` in terrain.frag). That is the right direction because the dome
        //is the better measurement of the two — prefiltered, sampled along the real normal —
        //where ambient/hemisphere is a three-axis approximation of the same quantity.
        //
        //Zeroing `iblIrradiance` instead would have been the OTHER resolution, and it is the
        //one to reach for only if a scene ever supplies a genuinely better analytic sky than
        //its dome. It would have to land after <lights_fragment_maps> (the chunk that FILLS
        //iblIrradiance); anywhere earlier is a write three overwrites a few lines later.

        //THE ENVIRONMENT'S MAGNITUDE. <lights_fragment_maps> is the chunk that FILLS
        //iblIrradiance (the dome's diffuse half) and `radiance` (its specular half) — the long
        //note above already establishes that, as the reason a zeroing would have had to land
        //here rather than earlier. So this is the one slot where both env-derived terms exist
        //and nothing of a-land's has been mixed into them yet: our probe irradiance and ground
        //bounce went into `irradiance`, which is a different variable and is left alone.
        //
        //Why a scale at all: the captured dome is a faithful description of where the sky's
        //light comes from and a worthless one of how much, because its absolute level is
        //downstream of whatever grading the sky library chose for its own appearance.
        //SkyEnvironment measures the capture's own irradiance and divides SkyPhotometry's
        //answer by it; this is that ratio.
        //
        //Guarded on the chunk being present, because the replace is silent when it is not and
        //an environment at the wrong magnitude looks like a bad bake rather than a missed splice.
        if(shader.fragmentShader.indexOf('#include <lights_fragment_maps>') !== -1){
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <lights_fragment_maps>', [
              '#include <lights_fragment_maps>',
              '{',
              //THE SKY THIS POINT CAN SEE (SKYVIS_GLSL): on both halves, so a dark-and-shiny
              //surface in deep shade does not mirror an open sky either. The diffuse half is
              //multi-bounce compensated with the surface's own albedo, as the terrain's is.
              '  float alandSkyV = alandSkyVisAt(vAlandWorldPos);',
              //ONLY THE SKY HALF IS OCCLUDED. The baked visibility is the UPPER hemisphere's; the
              //environment's lower half is the sunlit GROUND (SkyEnvironment._equirect), the
              //bounce that lights an underside or a wall. Scaling all of it removed that too, and a
              //tree in shade went near black (David, 2026-12-06: "no ground reflections"). Diffuse:
              //(1 + n.y)/2 of a cosine lobe faces the sky. Reflection: occluded only when the
              //mirrored ray points up at it.
              '  vec3 alandNw = inverseTransformDirection(normal, viewMatrix);',
              '  float alandVd = mix(1.0, alandSkyV, clamp(0.5 + 0.5 * alandNw.y, 0.0, 1.0));',
              '  vec3 alandRw = reflect(normalize(vAlandWorldPos - cameraPosition), alandNw);',
              '  float alandVs = mix(1.0, alandSkyV, smoothstep(-0.1, 0.2, alandRw.y));',
              '  #if defined( USE_ENVMAP ) && defined( RE_IndirectDiffuse )',
              '  iblIrradiance *= u_alandEnvScale * alandSkyMultiBounce(alandVd, diffuseColor.rgb);',
              '  #endif',
              '  #if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )',
              '  radiance *= u_alandEnvScale * alandVs;',
              '  #endif',
              '}'
            ].join('\n'));
        } else {
          console.warn('[ObjectMaterial] no <lights_fragment_maps> to hang the environment ' +
                       'scale on — objects will take the captured sky at its un-corrected ' +
                       'magnitude while the terrain takes it corrected. The two will disagree.');
        }

        //The sun's shadow has to go INSIDE that same chunk, not after it (see _sunLitChunk:
        //three consumes each directional light the moment it evaluates it). So expand the
        //stock chunk in place — AFTER the indirect hook above, which needs the #include line
        //to still be there to append to. The two are order-dependent, not independent.
        var sunLit = _sunLitChunk(causticsOn);
        if(sunLit){
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <lights_fragment_begin>', sunLit);
        }

        //Post-light hook: opaque_fragment writes gl_FragColor from outgoingLight. We land
        //AFTER it and BEFORE <fog_fragment>/<tonemapping_fragment>, which is the same slot
        //a post-processing pass would have occupied if A-Frame had one.
        var post = _chunks(ext, 'objectPostLight');
        if(post){
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <opaque_fragment>', [
              '#include <opaque_fragment>',
              '{',
              post,
              '}'
            ].join('\n'));
        }

        //The exposure three will not apply in a render target (see _spliceOffscreenTone).
        _spliceOffscreenTone(shader);
      };

      //Patched and unpatched programs must not share a cache entry, and a new chunk
      //registration must force a fresh compile.
      //
      //...and neither may the two FOG variants. a-starry-sky swaps THREE.ShaderChunk.fog_*
      //asynchronously, after its assets land, so a material compiled before the swap holds
      //stock fog and one compiled after holds the atmospheric version — with the vFogWorldPosition
      //repair above only present in the latter. Three's own cache key hashes material state,
      //never chunk CONTENTS, so without this the two collide: whichever compiled first is
      //handed to the other, and which fog an object ends up with depends on whether its GLB
      //finished loading before or after the sky did. That is nondeterministic across reloads,
      //which is precisely the kind of bug that reads as "it fixed itself". TerrainMaterial
      //already keys on this; objects were the half that did not.
      m.customProgramCacheKey = function(){
        //Both fog decisions, not just "is it starry": the two a-starry-sky builds splice
        //different varyings in, so they are different programs. TerrainMaterial.starryFogVariant
        //names all three cases and is the single source of truth for both halves.
        var TM = ALand.runtime.TerrainMaterial;
        var fog = TM && TM.starryFogVariant ? TM.starryFogVariant() : 'aland-std-fog';
        return 'aland-object-' + _generation + '-' + fog + (_mipAlphaWanted(m) ? '-mipa' : '') + _shareKey(m);
      };
      _hookOffscreenTone(m);
      m.needsUpdate = true;
      _adopted.push(m);
      return m;
    },

    //Drop a disposed material from the adoption list (the instancer disposes on rebuild).
    release: function(material){
      var i = _adopted.indexOf(material);
      if(i >= 0) _adopted.splice(i, 1);
    },

    //Upload a probe volume as the SH-L1 slice atlas every object samples. Pass null to
    //clear (objects fall back to real-time lighting only). `vol` is a live LightBake result
    //(`probes`: L2 float32, 27 a probe — packed to L1 here) OR a shipped file from
    //LightReader.loadProbes (`packedHalf`: shPackL1's 12 values a probe, already half
    //floats — uploaded as-is). Either may carry the terrain layout's `base` + `layers`.
    //
    //Half-float: SH coefficients are SIGNED and long-tailed (a bright bounce is hundreds
    //of lux, a dim one is hundredths), so a byte encoding would need a sign trick AND an
    //exposure. Half-float carries both honestly, and WebGL2 filters it linearly for free.
    setProbeVolume: function(vol){
      var u = _bus;
      if(u.u_alandShArray.value){ u.u_alandShArray.value.dispose(); u.u_alandShArray.value = null; }

      var dims = vol && vol.dims;
      var L2 = vol && vol.probes, PH = vol && vol.packedHalf;
      if(!(L2 || PH) || !dims || typeof THREE === 'undefined'){ u.u_alandShOn.value = 0; _probesLoaded = false; return; }
      var half = THREE.DataUtils && THREE.DataUtils.toHalfFloat;
      if(!half){ u.u_alandShOn.value = 0; _probesLoaded = false; console.warn('[ObjectMaterial] THREE.DataUtils.toHalfFloat missing — probe volume disabled'); return; }

      var nx = dims.nx | 0, ny = dims.ny | 0, nz = dims.nz | 0;
      var L = ALand.core.lights;
      var terrain = vol.layout === 'terrain' && vol.base && vol.layers;
      //Atlas: width = nx*ny (slice iy at column offset iy*nx), height = nz. MUST match
      //alandShSlice() above — this packing and that fetch are one contract.
      var W = nx * ny, H = nz;
      var dr = new Uint16Array(W * H * 4), dg = new Uint16Array(W * H * 4), db = new Uint16Array(W * H * 4);
      var packed = new Float32Array(12);
      for(var iz = 0; iz < nz; iz++){
        for(var iy = 0; iy < ny; iy++){
          for(var ix = 0; ix < nx; ix++){
            //File/bake packing: idx = ix + nx*(iy + ny*iz).
            var pi = ix + nx * (iy + ny * iz);
            var dst = ((iz * W) + (iy * nx + ix)) * 4;
            if(PH){
              var so = pi * 12;
              for(var c0 = 0; c0 < 4; c0++){
                dr[dst + c0] = PH[so + c0]; dg[dst + c0] = PH[so + 4 + c0]; db[dst + c0] = PH[so + 8 + c0];
              }
              continue;
            }
            L.shPackL1(L2, pi * L.PROBE_STRIDE_L2, packed);
            //three's toHalfFloat clamps ±Inf to ±65504 but passes NaN straight through, and one
            //NaN probe blacks out every object within a cell of it. Scrub it to "no bounce",
            //the same answer lights.encodeProbeFile writes into the shipped file.
            for(var pc = 0; pc < 12; pc++) if(packed[pc] !== packed[pc]) packed[pc] = 0;
            for(var c = 0; c < 4; c++){
              dr[dst + c] = half(packed[c]);
              dg[dst + c] = half(packed[4 + c]);
              db[dst + c] = half(packed[8 + c]);
            }
          }
        }
      }
      var planes = [dr, dg, db];
      var mn = vol.bounds.min, mx = vol.bounds.max;
      if(terrain){
        //Layer 3: ground height above bounds.min.y as hi + lo halves (see PROBE_GLSL).
        var dh = new Uint16Array(W * H * 4), fromHalf = THREE.DataUtils.fromHalfFloat || L.halfToFloat;
        for(var bz = 0; bz < nz; bz++) for(var bx = 0; bx < nx; bx++){
          var rel = vol.base[bx + nx * bz] - mn.y, hi = half(rel);
          var o = (bz * W + bx) * 4;
          dh[o] = hi; dh[o + 1] = half(rel - fromHalf(hi));
        }
        planes.push(dh);
      }
      u.u_alandShArray.value = _atlasArray(planes, W, H);

      u.u_alandShMin.value = _vec3(mn.x, mn.y, mn.z);
      u.u_alandShInvSize.value = _vec3(1 / Math.max(1e-6, mx.x - mn.x),
                                       1 / Math.max(1e-6, mx.y - mn.y),
                                       1 / Math.max(1e-6, mx.z - mn.z));
      u.u_alandShDims.value = _vec3(nx, ny, nz);
      var SL = u.u_alandShLayers.value;
      if(terrain){ SL.x = vol.layers.first; SL.y = vol.layers.h0; SL.z = 1 / Math.log(vol.layers.ratio); SL.w = 1; }
      else { SL.x = 0; SL.y = 1; SL.z = 1; SL.w = 0; }
      u.u_alandShOn.value = 1;
      _probesLoaded = true;
    },

    //Hand objects the terrain's world-space lightmap, so alandGroundBounce() can read the
    //sky visibility and bent normal under an object the same way terrain.frag reads them
    //under a fragment. `s` is {tex, origin:[x,z], extent:[w,h]}; pass null to switch off.
    //
    //WE DO NOT OWN THIS TEXTURE. The director created it and the director disposes it —
    //this is the same object, bound a second time, not a copy. So there is no dispose()
    //here, deliberately: freeing it would pull it out from under the terrain patches that
    //are still sampling it.
    //
    //Cheap to call — the bus is shared BY REFERENCE with every adopted material, so this
    //is one write for the whole scene rather than a walk over it.
    //THE SKY VOLUME (LightBake.encodeSkyVolume's {bytes, manifest}; lighting-sky.bin in a build):
    //what a MOVING receiver's sky is occluded by. One R8 array texture, uploaded here and bound by
    //reference on the bus, so every sunShadow material sees it at once. null switches it off.
    //Owned here: a new volume disposes the old one.
    setSkyVolume: function(manifest, bytes){
      var u = _bus;
      if(_skyVolTex){ _skyVolTex.dispose(); _skyVolTex = null; }
      var M = manifest, L = M && M.heights ? Math.min(6, M.heights.length) : 0;
      if(!M || !bytes || !L || !(M.nx > 1) || !(M.nz > 1) || bytes.length < M.nx * M.nz * (L + 2)){
        u.u_alandSkyVol.value = null; u.u_alandSkyVolOn.value = 0;
        return false;
      }
      var t = new THREE.DataArrayTexture(bytes, M.nx, M.nz, L + 2);
      t.format = THREE.RedFormat; t.type = THREE.UnsignedByteType;
      t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
      t.wrapS = THREE.ClampToEdgeWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
      t.generateMipmaps = false; t.unpackAlignment = 1;      //R8 rows are not 4-byte aligned in general
      t.colorSpace = THREE.NoColorSpace;
      t.needsUpdate = true;
      _skyVolTex = t;
      var ex = M.extent || [1, 1];
      u.u_alandSkyVol.value = t;
      u.u_alandSkyVolFrame.value.set(0, 0, 1 / Math.max(1e-6, ex[0]), 1 / Math.max(1e-6, ex[1]));
      u.u_alandSkyVolGround.value.set(M.groundRange[0], Math.max(1e-6, M.groundRange[1] - M.groundRange[0]));
      var H = u.u_alandSkyVolH.value;
      for(var i = 0; i < 6; i++) H[i] = i < L ? +M.heights[i] : (i ? H[i - 1] + 1 : 1);
      u.u_alandSkyVolN.value = L;
      u.u_alandSkyVolOn.value = 1;
      return true;
    },

    setGroundLight: function(s){
      var u = _bus;
      if(!s || !s.tex){ u.u_alandGndTex.value = null; u.u_alandGndOn.value = 0; return; }
      u.u_alandGndTex.value = s.tex;
      var o = s.origin || [0, 0], e = s.extent || [1, 1];
      u.u_alandGndOrigin.value.set(o[0], o[1]);
      u.u_alandGndExtent.value.set(Math.max(1e-6, e[0]), Math.max(1e-6, e[1]));
      u.u_alandGndOn.value = 1;
    },

    //The footprint windows (ImpressionField.ensureTextures' { near, far }: objects read the
    //near one, out of the field atlas) and the field for its placement, or null: off. The director calls it every
    //frame a field lives.
    setPrintWindows: function(tex, f){
      var u = _bus;
      if(!tex || !tex.near || !f){ u.u_alandPrintOn.value = 0; return; }
      u.u_alandPrintOrigin.value.set(f.originX, f.originZ);
      u.u_alandPrintExtent.value.set(f.extentM, f.extentM);
      u.u_alandPrintOn.value = 1;
    },

    //What the ground bounces, linear RGB 0..1. The bake's albedo grid is a bake INPUT and
    //never ships, so objects get one scene-wide colour rather than a lookup — set it from
    //the dominant terrain material if you want a red-rock world to glow red on its props.
    setGroundAlbedo: function(rgb){
      if(!rgb) return;
      _bus.u_alandGndAlbedo.value.set(rgb[0], rgb[1], rgb[2]);
    },

    //Show/hide the baked probes WITHOUT discarding them — the editor's Preview checkbox.
    //It has to reach objects too: the terrain's preview flag is a shader uniform on the
    //terrain material, and objects sample an entirely different thing (this SH atlas), so
    //gating only the terrain left the bake half-on — objects stayed baked with the preview
    //off, which is exactly the A/B comparison the checkbox exists to make honest.
    setProbePreview: function(on){
      _bus.u_alandShOn.value = (on && _probesLoaded) ? 1 : 0;
    },

    //The objects' half of the sun shadow: TerrainSunCSM's EVSM cascades. `s` is that
    //object's uniforms() snapshot (pass null to switch the cascades off). Cheap to call —
    //the bus is shared BY REFERENCE with every adopted material, so this is one write for
    //the whole world, not a loop over the scene.
    //Install applyPhotometry on ONE material, idempotently. The material-level twin of
    //applyPhotometry, which works on a shader: this wraps onBeforeCompile so the patch happens
    //at every (re)compile, and marks the material so a second call is free.
    //
    //⚠ IT GOES ON THE END OF THE CHAIN, which is what makes it safe to call late. applyPhotometry
    //expands `#include <lights_fragment_begin>`, consuming that token — so it must run after any
    //hook that splices around it. Wrapping an existing onBeforeCompile puts it last by
    //construction.
    ensurePhotometry: function(m, opts){
      if(!m || _photometrySet.has(m)) return false;
      //ADOPTED MATERIALS ALREADY HAVE IT. adopt() splices the same substitution through
      //_sunLitChunk, so applyPhotometry would correctly decline — but only after we had wrapped
      //the material and armed a warning, which is how a scene full of perfectly-lit trees
      //produced a wall of "SI magnitudes DECLINED" and buried the one object that was really
      //broken. Ask the WeakSet, not userData: adoption cannot be recorded in userData because
      //userData round-trips through the GLB (see _adoptedSet).
      if(_adoptedSet.has(m)) return false;
      //Only materials that actually consume three's light list. A raw ShaderMaterial does its
      //own thing and a toneMapped:false material is opting out of the exposure entirely, so
      //neither is ours to touch.
      if(!(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial ||
           m.isMeshPhongMaterial || m.isMeshLambertMaterial)) return false;
      if(m.toneMapped === false) return false;

      var prev = m.onBeforeCompile;
      var self = this;
      m.onBeforeCompile = function(shader, renderer){
        if(prev) prev.call(this, shader, renderer);
        //SAY SO WHEN IT DECLINES. The material is in _photometrySet either way, so an audit
        //would report it as handled while the substitution never landed — a black object and a
        //clean bill of health at once. That combination cost a debugging round.
        //A material that carries its own LOCAL reflection (userData.alandLocalReflection — e.g. an
        //avatar's reflection probe) keeps it un-occluded; read at compile, keyed below.
        var o2 = opts;
        if(this.userData && this.userData.alandLocalReflection) o2 = Object.assign({}, opts || {}, {localReflection: true});
        var landed = self.applyPhotometry(shader, o2);
        if(landed) _shareSamplers(shader, m, !!(o2 && o2.sunShadow));
        if(landed){
          _photometryLanded.add(m);
          _photometrySrc.set(m, shader.fragmentShader);
          _photometryShader.set(m, shader);
        } else if(!_photometryWarned.has(m)){
          _photometryWarned.add(m);
          console.warn('[a-land] SI magnitudes DECLINED for material "' + (m.name || '(unnamed)') +
                       '" (' + m.type + ') — it will be lit on the pre-SI scale and read black by ' +
                       'day. Most likely something already consumed <lights_fragment_begin>.');
        }
      };
      var prevKey = m.customProgramCacheKey;
      //⚠ THE KEY HAS TO NAME THE VARIANT, not just the fact of patching. three hands two
      //materials with matching parameters the SAME compiled program, and a shadowed and an
      //unshadowed patch are different programs — one carries SUN_GLSL and its samplers, the
      //other does not. Sharing a key between them means whichever compiled first wins, and the
      //other silently renders with the wrong one.
      var keyTag = '-alandsi' + (opts && opts.sunShadow ? '-sunshadow' : '');
      var wantsCaustics = !!(opts && opts.sunShadow && opts.caustics);
      if(wantsCaustics) _photometryCaustics.push(m);
      m.customProgramCacheKey = function(){
        return (prevKey ? prevKey.call(this) : 'stock') + keyTag + (wantsCaustics && _causticsArmed ? '-caustics' : '') +
               (this.userData && this.userData.alandLocalReflection ? '-lrefl' : '') + _shareKey(m);
      };
      _hookOffscreenTone(m);
      _photometrySet.add(m);
      m.needsUpdate = true;
      return true;
    },

    //Sweep a subtree and hand a-land's SI magnitudes to every lit material in it.
    //
    //WHY A SWEEP AND NOT A ONE-SHOT. a-land drives renderer.toneMappingExposure globally, so
    //ANY lit material that misses the lux substitution is fifteen stops under — black by day,
    //and confusingly bright at night when the exposure climbs back. Asking each consumer to
    //remember is the wrong contract: the library that moved the exposure owns the consequence.
    //
    //And a one-shot at load is not enough either. Materials appear late — merged hair built
    //after the character loads, a decimated shadow stand-in, a prop streamed in, a variant
    //cloned on first use. Each one that arrives after the pass would silently render black.
    //Returns the number newly patched.
    //
    //⚠ THE SWEEP CANNOT ASK FOR THE SUN SHADOW, and that is deliberate rather than an
    //oversight: `opts.worldPos` names a varying that only the material's OWN author knows the
    //spelling of, and a sweep patching a stranger's shader with a guessed varying name would
    //fail to compile. So a third party that wants the shadow must call ensurePhotometry itself,
    //with its own varying, BEFORE the sweep reaches the material — ensurePhotometry is
    //idempotent on _photometrySet, so first call wins and a later sweep is a no-op.
    //
    //In practice that is easy: materials only become sweepable once their meshes are in the
    //scene graph, and a loader that adds meshes and patches them in one synchronous pass cannot
    //be interrupted by the 2 s sweep. If a material somehow reaches the sweep first it is still
    //correctly LIT — it just misses the shadow, and photometryAudit reports it as `patched`.
    sweepPhotometry: function(root, opts){
      if(!root || typeof root.traverse !== 'function') return 0;
      var n = 0, self = this;
      root.traverse(function(o){
        if(!o.isMesh && !o.isSkinnedMesh && !o.isInstancedMesh) return;
        var mats = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < mats.length; i++){ if(self.ensurePhotometry(mats[i], opts)) n++; }
      });
      return n;
    },

    //WHY IS THAT THING BLACK. Walks a subtree and reports, per material, whether it is carrying
    //a-land's SI magnitudes and — if not — the reason. Every skip below is a legitimate one for
    //SOME material and a bug for others, which is exactly why it has to be printed rather than
    //assumed.
    //
    //  adopted        — went through adopt(); it has the substitution built in. Fine.
    //  patched        — carrying it via ensurePhotometry. Fine.
    //  not-lit-class  — a raw ShaderMaterial or MeshBasicMaterial. It does not read three's
    //                   light list, so there is nothing to substitute. Correct to skip IF the
    //                   thing genuinely lights itself; a BUG if it was expected to be lit.
    //  toneMapped:off — opted out of the renderer's exposure, so it must also opt out of the
    //                   lux that exposure is metered for. Correct to skip.
    photometryAudit: function(root){
      if(!root || typeof root.traverse !== 'function'){ console.warn('[a-land] no subtree'); return []; }
      var rows = [], seen = [];
      root.traverse(function(o){
        if(!o.isMesh && !o.isSkinnedMesh && !o.isInstancedMesh) return;
        var mats = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < mats.length; i++){
          var m = mats[i];
          if(!m || seen.indexOf(m) !== -1) continue;
          seen.push(m);
          var why;
          if(_adoptedSet.has(m)) why = 'adopted';
          else if(_photometryLanded.has(m)) why = 'patched';
          //WRAPPED BUT NOT LANDED is the state that lies. The wrapper is on, so a naive audit
          //says "patched", but applyPhotometry declined at compile time and the object is lit
          //on the old scale. It gets its own row value so it can never hide as a success again.
          else if(_photometrySet.has(m)) why = 'SKIPPED wrapped-but-declined';
          else if(m.toneMapped === false) why = 'SKIPPED toneMapped:off';
          else if(!(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial ||
                    m.isMeshPhongMaterial || m.isMeshLambertMaterial)) why = 'SKIPPED not-lit-class';
          else why = 'SKIPPED unpatched';
          rows.push({material: m.name || '(unnamed)', node: o.name || '(unnamed)',
                     type: m.type, lit: why});
        }
      });
      if(typeof console !== 'undefined'){
        if(console.table) console.table(rows); else console.log(rows);
        var bad = rows.filter(function(r){ return r.lit.indexOf('SKIPPED') === 0; });
        console.log('[a-land] ' + rows.length + ' material(s), ' + bad.length + ' not carrying SI lux');
      }
      return rows;
    },

    //WHY IS THAT SPECIFIC THING STILL BLACK. Everything above reports on INTENT — was it
    //wrapped, did the patch return true. This reports on the artefact: what the shader actually
    //says, and what the uniforms actually hold. When the two disagree with the picture, one of
    //them is lying and this is how you find out which.
    //
    //Pass a material (from photometryAudit's rows, or mesh.material).
    dumpPhotometry: function(m){
      if(!m){ console.warn('[a-land] pass a material'); return null; }
      var src = _photometrySrc.get(m) || null;
      var loop = null, decl = null;
      if(src){
        var i = src.indexOf('u_alandSunLuxOn > 0.5');
        //The lines around the substitution, so you can see WHAT ELSE is in that loop with it —
        //a later write to directLight.color would silently undo us and look identical to never
        //having patched at all.
        if(i >= 0) loop = src.slice(Math.max(0, i - 400), i + 400);
        decl = src.indexOf('uniform vec3 u_alandSunLuxRGB') >= 0;
      }
      var b = _bus;
      var out = {
        name: m.name || '(unnamed)', type: m.type,
        adopted: _adoptedSet.has(m),
        wrapped: _photometrySet.has(m),
        landed: _photometryLanded.has(m),
        haveSource: !!src,
        uniformDeclared: decl,
        substitutionPresent: !!loop,
        //THE UNIFORMS AS THEY ARE RIGHT NOW. If these are zero while the sun is up, the problem
        //is upstream in land-terrain, not in this material.
        sunLuxOn: b.u_alandSunLuxOn.value,
        sunLuxRGB: [b.u_alandSunLuxRGB.value.x, b.u_alandSunLuxRGB.value.y, b.u_alandSunLuxRGB.value.z],
        envScale: [b.u_alandEnvScale.value.x, b.u_alandEnvScale.value.y, b.u_alandEnvScale.value.z],
        //Does the compiled shader's uniform table point at the same objects the bus does? A
        //copy there renders the material frozen at whatever the sun was when it compiled.
        //Read from the SHADER (kept in _photometryShader), never from the material — see the
        //note where that WeakMap is declared.
        sharesBus: (function(){
          var sh = _photometryShader.get(m) || (m.uniforms ? m : null);
          if(!sh || !sh.uniforms) return _adoptedSet.has(m) ? 'unknown (adopted)' : 'unknown';
          return sh.uniforms.u_alandSunLuxOn === b.u_alandSunLuxOn;
        })(),

        //THE SHADOW, WHICH IS A SEPARATE QUESTION FROM THE MAGNITUDE and fails differently.
        //Three things must all be true for a material to darken under a hill, and each one
        //looks identical from the outside — the object simply stays lit:
        //
        //  sunShadow  the material ASKED for it. adopt() always does; the narrow patch only
        //             when the caller passed {sunShadow:true}, which it can only do if it has
        //             a world-position varying to offer. false here = nothing else matters.
        //  hzOn       the horizon atlas is BUILT and uploaded. It is a runtime rebuild (~1.5 s
        //             of shard workers) driven by the world's `lighting.horizon` recipe, so a
        //             world without one leaves this 0 and NOTHING receives hill shadows —
        //             terrain included. Check this before blaming a material.
        //  csmOn      the sun cascades have rendered at least once.
        //
        //⚠ AND EVEN WITH ALL THREE, THE HORIZON TERM IS ZERO ABOVE ~25 DEGREES OF SUN. It is
        //direct-sun occlusion capped by the sun's own share, peaking near 8 degrees: measured
        //on a real 4 km world it shadows 37.6% of the ground at 8 deg, 1.1% at 25 deg and
        //0.00% at 60. Testing it at midday tells you nothing at all.
        sunShadow: !!(src && src.indexOf('directLight.color *= alandVis') !== -1),
        hzOn: b.u_alandHzOn.value,
        csmOn: b.u_alandCsmOn.value
      };
      console.log('[a-land photometry]', out);
      if(loop) console.log('--- the light loop around the substitution ---\n' + loop);
      else if(src) console.log('--- NO substitution in the final shader, despite landing ---');
      return out;
    },

    //Test seam: the shared uniform bus. Exposed so a test can assert that a patched shader
    //shares it BY REFERENCE — a copied uniform freezes that object at whatever the sun was
    //doing when its program compiled, and nothing errors.
    _bus: function(){ return _bus; },

    //HAND a-land's SI MAGNITUDES TO A MATERIAL THIS LIBRARY DID NOT ADOPT.
    //
    //WHY THIS HAS TO EXIST. Once a-land drives renderer.toneMappingExposure from EV100, that
    //exposure is GLOBAL and the lux substitution is PER-MATERIAL. Anything in the scene that
    //takes the first without the second is lit by a-starry-sky's ~4-unit directional light and
    //then exposed for ~100,000 lux — about fifteen stops under, which renders as BLACK. Not
    //subtly wrong: gone.
    //
    //Adopted objects and the terrain are fine because they carry the substitution themselves.
    //The vulnerable set is every stock-lit material a scene author brought and did not hand to
    //adopt() — a character with its own shading (a SkinnedMesh cannot be replaced wholesale
    //without losing skinning, the depth pass and colour management), a prop dropped straight
    //into the graph, anything from a sibling library that uses three's light list.
    //
    //(a-water is NOT in that set, and the distinction is worth keeping straight: its ocean
    //material is a raw ShaderMaterial that never includes <tonemapping_fragment>, so the global
    //exposure does not reach it and it needs nothing from here.)
    //
    //HOW TO USE IT. Call from inside your own onBeforeCompile, passing the shader:
    //
    //    var prev = m.onBeforeCompile;
    //    m.onBeforeCompile = function(shader, renderer){
    //      if(prev) prev.call(this, shader, renderer);
    //      ALand.runtime.ObjectMaterial.applyPhotometry(shader);
    //    };
    //
    //⚠ CALL IT LAST, after your own splices. It EXPANDS '#include <lights_fragment_begin>' in
    //order to reach inside the unrolled directional loop, which consumes that token — so any
    //hook of yours that splices around the include must already have run. (adopt() expands the
    //same token, which is why an adopted material is detected and skipped rather than patched
    //twice.)
    //
    //Returns true if it patched, false if it declined (already patched, or the chunks are not
    //the shape it knows). A false is worth logging on the caller's side — it means that object
    //is about to be lit on the old scale.
    applyPhotometry: function(shader, opts){
      if(!shader || typeof shader.fragmentShader !== 'string') return false;
      //THE SUN'S SHADOW, OPTIONALLY — the second thing an unadopted material cannot get for
      //itself. `castShadow`/`receiveShadow` are INERT for this sun: three's own shadow map is
      //not what a-land uses, so a material that sets receiveShadow and expects to darken under
      //a hill will stay lit and nothing will say why.
      //
      //  opts.sunShadow  true to receive the horizon self-shadow AND the EVSM cascades
      //  opts.hero       true ONLY for the character registered with SunCSM.setHero — his own
      //                  high-resolution self-shadow cascade. Wrong for anything else: it also
      //                  lifts the material out of the ordinary cascades' self-occlusion.
      //  opts.caustics   true to receive a sibling ocean's CAUSTICS on the sun, as adopted objects do (needs
      //                  sunShadow: it rides the same world position). Compiled in once a sibling has handed
      //                  caustics over (armCaustics recompiles the materials that asked); until then, nothing.
      //                  A character swimming among the rocks is lit by the same web of light they are.
      //  opts.worldPos   OPTIONAL name of a world-position varying the caller already has.
      //                  Omit it and this adds its own — see below. SUN_GLSL references no
      //                  varyings at all (it takes the position as an argument), so any name
      //                  works.
      //
      //Both terms are world-space lookups — the horizon atlas is indexed by world XZ and the
      //cascades by a world point projected into each cascade's matrix — so a world position is
      //required either way.
      //
      //⚠ DEFAULT TO ADDING OUR OWN, AND DO NOT MAKE THE CALLER PROMISE ONE. Naming a caller's
      //varying couples this patch to how widely that caller sprays it, and callers do not spray
      //it evenly: peaceful-island patches its character's SHADING through an allow-list (skin,
      //cloth, hair) but hands out SI magnitudes to EVERY material unconditionally, because units
      //are not a look. Pass a varying under those terms and the materials in the second set but
      //not the first — an eye shell, teeth, the ORIGINAL of a material whose clone got shaded —
      //compile against an identifier that was never declared, and the whole program fails to
      //link. That is a black object and a wall of console noise, from an option that read as
      //harmless.
      var wantSun = !!(opts && opts.sunShadow);
      var ownPos = wantSun && !(opts && opts.worldPos);
      //⚠ ADDING OUR OWN VARYING MEANS TOUCHING THE VERTEX STAGE, so it has to be there. This
      //runs inside somebody's onBeforeCompile: throwing here does not fail one option, it
      //aborts the hook and leaves the material half-patched with no way to tell. Drop to
      //magnitude-only and SAY SO — being lit on the right scale without a shadow is a bad
      //day; being unlit is a broken one.
      if(ownPos && typeof shader.vertexShader !== 'string'){
        console.warn('[ObjectMaterial] sunShadow needs a vertex shader to add its world-position ' +
                     'varying to, and this shader has none — falling back to magnitude only. ' +
                     'Pass opts.worldPos if you already have one.');
        wantSun = false; ownPos = false;
      }
      var wpos = (opts && opts.worldPos) || 'vAlandWorldPos';
      //Already carries them, from adopt() or from a previous call. Re-declaring a uniform is a
      //compile error, and re-substituting would be harmless but pointless.
      if(shader.fragmentShader.indexOf('u_alandSunLuxOn') !== -1) return false;

      //⚠ THE INCLUDE IS NOT EXPANDED YET. At onBeforeCompile time shader.fragmentShader holds
      //the literal string '#include <lights_fragment_begin>' — three expands includes AFTER this
      //hook runs. So the directional loop's anchor is not in the fragment shader at all; it is in
      //THREE.ShaderChunk. Searching the shader for it finds nothing, silently, and the sun is
      //never substituted while the sky half (whose include we merely append to) still works — so
      //the function appears to succeed and the object renders fifteen stops under. That is
      //exactly how this failed the first time. adopt() has always read the chunk instead
      //(_sunLitChunk); this now does the same.
      var INC = '#include <lights_fragment_begin>';
      var ANCHOR = 'getDirectionalLightInfo( directionalLight, directLight );';
      var MAPS = '#include <lights_fragment_maps>';
      var chunk = THREE.ShaderChunk && THREE.ShaderChunk.lights_fragment_begin;
      var hasSun = (typeof chunk === 'string') && chunk.indexOf(ANCHOR) !== -1 &&
                   shader.fragmentShader.indexOf(INC) !== -1;
      var hasMaps = shader.fragmentShader.indexOf(MAPS) !== -1;
      //The SUN half is the one that matters — it is the fifteen-stop error. Declining outright
      //when it cannot be done is deliberate: a partial patch that fixes only the sky would leave
      //the object black and the caller believing it had been handled.
      if(!hasSun) return false;

      //⚠ SUN_GLSL ALREADY DECLARES THESE THREE, along with the twenty it needs for the
      //cascades and the horizon — it is written to be self-declaring precisely so adopt() can
      //splice it as one block. So it REPLACES the short list rather than joining it; emitting
      //both is a duplicate-uniform compile error, and the message points at the chunk rather
      //than at here.
      //OUR OWN VARYING, written where adopt() writes its own: after <skinning_vertex> has
      //posed `transformed` and before <project_vertex> consumes it. Same expression, including
      //the instanced branch, because an InstancedMesh's world position is not modelMatrix alone
      //and an object whose shadow is sampled at the wrong place is worse than one with none.
      if(ownPos){
        if(shader.vertexShader.indexOf('vAlandWorldPos') === -1){
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec3 vAlandWorldPos;')
            .replace('#include <project_vertex>', [
              '#ifdef USE_INSTANCING',
              '  vAlandWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;',
              '#else',
              '  vAlandWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
              '#endif',
              '#include <project_vertex>'
            ].join('\n'));
        }
        if(shader.fragmentShader.indexOf('varying vec3 vAlandWorldPos;') === -1){
          shader.fragmentShader = 'varying vec3 vAlandWorldPos;\n' + shader.fragmentShader;
        }
      }

      //THE HERO CASCADE, opt-in per material. ⚠ A #define, PREPENDED to the source, rather than
      //material.defines — this runs inside onBeforeCompile, by which point three has already
      //built the program key and the defines block, so a late defines write reaches nothing and
      //the branch silently compiles out. (The failure looks exactly like the hero cascade not
      //working, which is a bad afternoon.) Only the character registered with SunCSM.setHero
      //should get this: it makes his material read his own map AND lift him out of the ordinary
      //cascades, both of which are wrong for anything that is not him.
      var heroDef = (wantSun && opts && opts.hero) ? '#define ALAND_HERO\n' : '';
      //The caustics: the very span adopt() splices (cut from terrain.frag) and its lookups, after SUN_GLSL.
      var caustics = wantSun && !!(opts && opts.caustics) && _causticsArmed && !!_causticSpan();

      shader.fragmentShader = heroDef + (wantSun ? _fieldGlsl() + '\n' + SUN_GLSL + '\n' + SKYVOL_GLSL : [
        'uniform vec3 u_alandSunLuxRGB;',
        'uniform float u_alandSunLuxOn;',
        'uniform vec3 u_alandEnvScale;'
      ].join('\n')) + '\n' + (caustics ? _causticSpan() + '\n' + OBJ_CAUSTIC_LOOKUPS + '\n' : '') + shader.fragmentShader;

      //BY REFERENCE, so one setSunLux/setEnvScale write reaches every material at once — the
      //same bus adopt() hands out. A copy here would freeze this object at whatever the sun was
      //doing when its program compiled.
      shader.uniforms = shader.uniforms || {};
      if(wantSun){
        //The WHOLE bus, for the same reason adopt() hands over the whole bus: SUN_GLSL declares
        //every one of them, and a declared-but-unbound sampler is where three quietly binds
        //texture unit 0 and the shadow comes back as whatever else was on that unit.
        for(var bk in _bus){ if(_bus.hasOwnProperty(bk)) shader.uniforms[bk] = _bus[bk]; }
      } else {
        shader.uniforms.u_alandSunLuxRGB = _bus.u_alandSunLuxRGB;
        shader.uniforms.u_alandSunLuxOn  = _bus.u_alandSunLuxOn;
        shader.uniforms.u_alandEnvScale  = _bus.u_alandEnvScale;
      }
      //the caustics' uniforms: TerrainMaterial's own objects, as adopt() binds them (one write lights all)
      if(caustics){
        var Wc = ALand.runtime.TerrainMaterial.sharedWaterUniforms();
        for(var ck in Wc.caustics) shader.uniforms[ck] = Wc.caustics[ck];
        shader.uniforms.u_waterFieldCenter    = Wc.field.u_waterFieldCenter;
        shader.uniforms.u_waterFieldHalfWidth = Wc.field.u_waterFieldHalfWidth;
        shader.uniforms.u_waterFieldOn        = Wc.field.u_waterFieldOn;
      }

      //The sun, index 0 only — the same rule terrain.frag and _sunLitChunk run on. A second
      //directional light (a moon on the far side of the sky) must not be handed the sun's lux.
      //
      //Expand the chunk in place, patched. ⚠ THIS CONSUMES THE INCLUDE TOKEN, so any other hook
      //that splices around '#include <lights_fragment_begin>' must have run ALREADY — see the
      //usage note above.
      //THE SAME SHAPE AS _sunLitChunk, and it has to stay the same shape: an object lit here
      //and the ground under it lit there must agree about both the visibility and the
      //magnitude, or the character reads as cut out of the scene.
      //
      //  * the HORIZON term is outside the index guard — a hill occludes every celestial
      //    light, the moon included;
      //  * the CASCADES are index 0 only, because they are rendered from the sun;
      //  * the lux substitution goes BEFORE the visibility multiply. alandVis is a FRACTION
      //    and has to scale what the light is actually worth; assigning after would throw the
      //    shadow away, which is the one ordering mistake here that still compiles.
      var sunLines = wantSun ? [
        '{',
        //directLight.direction is VIEW space (toward the light). viewMatrix's rotation is
        //orthonormal, so its inverse is its transpose — three dots, no matrix inverse.
        '  mat3 alandVm = mat3(viewMatrix);',
        '  vec3 alandL = normalize(vec3(dot(alandVm[0], directLight.direction),',
        '                               dot(alandVm[1], directLight.direction),',
        '                               dot(alandVm[2], directLight.direction)));',
        '  float alandVis = alandHorizonShadow(' + wpos + '.xz, alandL);',
        '  #if UNROLLED_LOOP_INDEX == 0',
        '    alandVis *= alandObjectSunShadow(' + wpos + ');',
        '    if (u_alandSunLuxOn > 0.5) directLight.color = u_alandSunLuxRGB;',
        //after the magnitude, before the shadow: _sunLitChunk's order
        caustics ? '    directLight.color *= alandCausticUnder(' + wpos + ');' : '',
        '  #endif',
        '  directLight.color *= alandVis;',
        '}'
      ] : [
        '#if UNROLLED_LOOP_INDEX == 0',
        '  if (u_alandSunLuxOn > 0.5) directLight.color = u_alandSunLuxRGB;',
        '#endif'
      ];

      shader.fragmentShader = shader.fragmentShader.replace(INC,
        chunk.replace(ANCHOR, [ANCHOR].concat(sunLines).join('\n')));

      //The sky, after the chunk that fills it. Same slot and same reasoning as adopt()'s.
      //
      //WITH sunShadow, THE SKY IS OCCLUDED TOO, and that is the half that shows in shade. The
      //shadow term above only removes the DIRECT sun; once it has, ambient is the entire
      //remaining light, so an object taking the full hemisphere stays bright in a place the
      //ground beside it has gone dark. alandHorizonSkyVis reads the sky fraction back out of
      //the atlas already bound for the shadow.
      //(2026-12-06) The sky it can see is read from the SKY VOLUME (alandSkyVolAt: the canopy and
      //every object over it, live as it walks), and — as for placed objects — only the SKY HALF
      //is occluded: the environment's lower half is the sunlit ground's bounce, which an underside
      //keeps. The diffuse half is multi-bounce compensated; the reflection is occluded only where
      //it mirrors the sky, and not at all for a material that carries its own LOCAL reflection
      //(opts.localReflection — a probe that already sees the trees and walls around it, which the
      //sky volume would darken a second time).
      if(hasMaps){
        var skyLines = wantSun ? [
          '  float alandSkyV = alandSkyVolAt(' + wpos + ');',
          '  vec3 alandNw = inverseTransformDirection(normal, viewMatrix);',
          '  float alandVd = mix(1.0, alandSkyV, clamp(0.5 + 0.5 * alandNw.y, 0.0, 1.0));',
          (opts && opts.localReflection) ? '  float alandVs = 1.0;' :
          '  float alandVs = mix(1.0, alandSkyV, smoothstep(-0.1, 0.2, reflect(normalize(' + wpos + ' - cameraPosition), alandNw).y));'
        ] : [];
        shader.fragmentShader = shader.fragmentShader.replace(MAPS, [
          MAPS,
          '{'
        ].concat(skyLines, [
          '  #if defined( USE_ENVMAP ) && defined( RE_IndirectDiffuse )',
          wantSun ? '  iblIrradiance *= u_alandEnvScale * alandSkyMultiBounce(alandVd, diffuseColor.rgb);'
                  : '  iblIrradiance *= u_alandEnvScale;',
          '  #endif',
          '  #if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )',
          wantSun ? '  radiance *= u_alandEnvScale * alandVs;' : '  radiance *= u_alandEnvScale;',
          '  #endif',
          '}'
        ]).join('\n'));
      }
      //The lux is only half the substitution; the other half is paying it back where three
      //does not (see _spliceOffscreenTone). ensurePhotometry installs the per-draw hook.
      _spliceOffscreenTone(shader);
      return true;
    },

    //The captured dome's per-channel magnitude correction. Null stands it down to (1,1,1).
    //Paired with TerrainMaterial.setEnvScale — SkyEnvironment calls both with the same value,
    //and they must never be called with different ones.
    setEnvScale: function(rgb){
      var v = _bus.u_alandEnvScale.value;
      if(!rgb){ v.set(1, 1, 1); return false; }
      v.set(rgb[0], rgb[1], rgb[2]);
      return true;
    },

    //The sun's illuminance perpendicular to the beam, per channel, in lux. Null hands the
    //magnitude back to three's directionalLights[0].color. Paired with
    //TerrainMaterial.setSunLux for the same reason.
    setSunLux: function(rgb){
      if(!rgb){ _bus.u_alandSunLuxOn.value = 0; return false; }
      _bus.u_alandSunLuxRGB.value.set(rgb[0], rgb[1], rgb[2]);
      _bus.u_alandSunLuxOn.value = 1;
      return true;
    },

    setSunShadow: function(s){
      var u = _bus;
      if(s && s.movers){
        u.u_alandMoverInfo.value = s.movers.info;
        u.u_alandMoverRight.value = s.movers.right;
        u.u_alandMoverUp.value = s.movers.up;
        u.u_alandMoverFwd.value = s.movers.fwd;
        u.u_alandMoverBox.value = s.movers.box;
        u.u_alandMoverAux.value = s.movers.aux;
        u.u_alandCsmParams.value.set(s.params[0], s.params[1], s.params[2], s.params[3]);
      }
      if(!s || !s.on){ u.u_alandCsmOn.value = 0; return; }
      u.u_alandCsmArray.value = s.map;
      u.u_alandCsmMat0.value.copy(s.matrices[0]);
      u.u_alandCsmMat1.value.copy(s.matrices[1]);
      u.u_alandCsmMat2.value.copy(s.matrices[2]);
      u.u_alandCsmSize.value.set(s.sizes[0], s.sizes[1], s.sizes[2]);
      u.u_alandCsmParams.value.set(s.params[0], s.params[1], s.params[2], s.params[3]);
      u.u_alandCsmBlur.value = s.blurTexels;
      if(s.slabs) u.u_alandCsmSlab.value.set(s.slabs[0], s.slabs[1], s.slabs[2]);
      if(s.texels) u.u_alandCsmTexel.value.set(s.texels[0], s.texels[1], s.texels[2]);
      if(s.soften) u.u_alandCsmSoften.value.set(s.soften[0], s.soften[1]);
      //THE HERO CASCADE. ⚠ The matrix is taken BY REFERENCE (see the bus): it is re-derived
      //every frame as the box rides the character, and copying it here would need this whole
      //function called 60 times a second — which for the terrain half means walking every
      //patch's uniform block. The scalars are stable (the extent is quantized) so they only
      //move when a hero is registered or replaced.
      u.u_alandHeroMap.value = s.heroMap || null;
      if(s.heroMat) u.u_alandHeroMat.value = s.heroMat;
      u.u_alandHeroSize.value = s.heroSize || 1;
      u.u_alandHeroSlab.value = s.heroSlab || 0;
      u.u_alandHeroTexel.value = s.heroTexel || 0;
      u.u_alandHeroSelfBias.value = s.heroSelfBias || 0;
      u.u_alandHeroOn.value = s.heroOn ? 1 : 0;
      u.u_alandCsmOn.value = 1;
    },

    //The land's half: the baked horizon map, the SAME texture and the same atlas layout the
    //terrain samples (TerrainDirector.setHorizonShadow uploads it once and hands it to both).
    //An object standing in a mountain's shadow needs this or it stands there in full sunlight.
    setHorizonShadow: function(tex, atlas, soft){
      var u = _bus;
      u.u_alandHzTex.value = tex || null;
      u.u_alandHzSoft.value = (soft != null) ? soft : 0.03;
      if(!tex || !atlas){ u.u_alandHzOn.value = 0; return; }
      u.u_alandHzAtlas.value.set(atlas.cols, atlas.rows, atlas.w, atlas.h);
      u.u_alandHzK.value = atlas.K;
      u.u_alandHzOrigin.value.set(0, 0);            //the bake frame IS the world frame
      u.u_alandHzExtent.value.set(atlas.worldX || 1, atlas.worldZ || 1);
      u.u_alandHzOn.value = 1;
    },

    //Frame tick: the one animated uniform every chunk can rely on.
    setTime: function(t){ _bus.u_alandTime.value = t; },

    //THE UNDERWATER CURRENT'S CLOCK, in seconds. land-terrain's tick writes it every frame.
    //Kept apart from setTime/u_alandTime on purpose: WIND_DECL is spliced into passes that
    //already declare u_alandTime and passes that do not, so the clock rides u_alandCurrent2.x.
    setCurrentTime: function(t){ _bus.u_alandCurrent2.value.x = +t || 0; },

    //The world's current, for every asset with config.current at once. All fields optional:
    //  dirDeg        compass bearing the water flows TOWARD (0 = +Z, 90 = +X)
    //  driftMs       steady drift, m/s (0.15 — a gentle coastal current)
    //  surgeMs       peak back-and-forth swell surge NEAR THE SURFACE, m/s (0.35). Each plant
    //                feels less of it the deeper it stands (linear wave theory, see currentBendW),
    //                when the instancer knows the water over it.
    //  surgePeriodS  swell period, s (8 — an ordinary ocean swell; 4 for a lake chop)
    //  enabled       false freezes every underwater plant where it stands
    //Returns the live values, so `setCurrent()` with no argument is a read.
    setCurrent: function(o){
      var c = _bus.u_alandCurrent.value, c2 = _bus.u_alandCurrent2.value;
      o = o || {};
      if(o.dirDeg != null && isFinite(o.dirDeg)){
        var r = +o.dirDeg * Math.PI / 180;
        c.x = Math.sin(r); c.y = Math.cos(r);
      }
      if(o.driftMs != null && +o.driftMs >= 0) c.z = +o.driftMs;
      if(o.surgePeriodS != null && +o.surgePeriodS > 0) c.w = +o.surgePeriodS;
      if(o.surgeMs != null && +o.surgeMs >= 0) c2.y = +o.surgeMs;
      if(o.enabled != null) c2.z = o.enabled ? 1 : 0;
      return {dirDeg: (Math.atan2(c.x, c.y) * 180 / Math.PI + 360) % 360, driftMs: c.z,
              surgeMs: c2.y, surgePeriodS: c.w, enabled: c2.z > 0.5};
    },

    //FOR A SIBLING (a-water's foam, waterfall curtain and mist, 2026-10-02): the land's light
    //occlusion, exactly as objects receive it, so white water standing in a canyon is shadowed
    //and sky-occluded the way a rock beside it is. Read-only and BY REFERENCE: the textures and
    //vectors are the live bus values (the director keeps them current through setHorizonShadow
    //and setGroundLight), so read this every frame rather than caching it. Never write to them.
    //  horizon: {tex, atlas Vector4(cols, rows, sliceW, sliceH), origin Vector2, extent Vector2,
    //            K, soft}: skyline angles, sampled as horizonShadow() in shaders.js does
    //            (az = atan(L.x, L.z), 0 = +Z, clockwise; lit = smoothstep(-soft, soft, alt - angle))
    //  ground:  {tex, origin Vector2, extent Vector2}: R ao, GB bent normal XZ, A SKY VISIBILITY
    //Either is null when it is off (unbaked, or its preview is switched off).
    siblingLight: function(){
      var u = _bus;
      return {
        horizon: (u.u_alandHzOn.value > 0.5 && u.u_alandHzTex.value) ? {
          tex: u.u_alandHzTex.value, atlas: u.u_alandHzAtlas.value, origin: u.u_alandHzOrigin.value,
          extent: u.u_alandHzExtent.value, K: u.u_alandHzK.value, soft: u.u_alandHzSoft.value
        } : null,
        ground: (u.u_alandGndOn.value > 0.5 && u.u_alandGndTex.value) ? {
          tex: u.u_alandGndTex.value, origin: u.u_alandGndOrigin.value, extent: u.u_alandGndExtent.value
        } : null
      };
    }
  };

  //The R/G/B slice atlases as ONE DataArrayTexture, layer per channel. A plain concatenation
  //of the three buffers — no render target and no blit, because unlike a streamed tile this
  //data is already on the CPU and arrives all at once.
  function _atlasArray(planes, w, h){
    var per = w * h * 4;
    var all = new Uint16Array(per * planes.length);
    for(var i = 0; i < planes.length; i++) all.set(planes[i], i * per);
    var t = new THREE.DataArrayTexture(all, w, h, planes.length);
    t.format = THREE.RGBAFormat;
    t.type = THREE.HalfFloatType;
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  }

  //--- WaterLightField: the sunlit water as a light source (a-water WATER-TYPES Phase 9b) --------
  //The water glow (terrain.frag alandShimmer) asks "how much of the water near here is in sun".
  //This bakes the answer as a top-down map:
  //  R = water(x) * sun visibility at x (horizon * objects' sun shadow, at the still level)
  //  G = water(x)
  //so a cliff's or a tree's shadow on the water shows in R, and R/G at any mip is the sunlit
  //FRACTION of the water in that patch, exact even where the patch is half shore. Mip-mapped, so
  //a patch of any size is ONE trilinear fetch: the mips are a blurred shadow map of the water.
  //
  //The model is WindBendField's: one small camera-following field, one fullscreen pass a frame.
  //It lives in this closure, not its own file, because it needs SUN_GLSL and the bus as they are,
  //and every page that draws objects already loads this file (a new file is a <script> tag on
  //every page and in editor/src/compile.js).
  //
  //THE GRID IS a-water's FIELD CASCADE 0 (same centre, half-width and resolution), so each texel
  //reads one field texel. The frame is recorded in u_waterLightFrame AT BAKE TIME rather than the
  //receivers reading the cascade's centre: the two systems tick in whichever order A-Frame gives
  //them, and when the cascade re-centres a receiver would otherwise read this map one snap off.
  //
  //Built lazily by land-terrain (_tickWaterLight) once a sibling has handed caustics over; baked
  //only while the viewer is above the water (the shimmer's only reader).
  R.WaterLightField = function(opts){
    this.renderer = opts.renderer;
    this.resolution = opts.resolution || 512;
    this.target = null;
    this._scene = null;
    this._camera = null;
    this._mat = null;
    this._savedViewport = new THREE.Vector4();
    this._savedScissor = new THREE.Vector4();
    this._build();
  };
  (function(P){
    P._build = function(){
      var res = this.resolution;
      //Two channels (sunlit water, water); half float filters and mip-maps on WebGL2.
      this.target = new THREE.WebGLRenderTarget(res, res, {
        type: THREE.HalfFloatType,
        format: (THREE.RGFormat != null ? THREE.RGFormat : THREE.RGBAFormat),
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: true
      });
      var W = ALand.runtime.TerrainMaterial.sharedWaterUniforms();
      var uniforms = {}, k;
      for(k in _bus) uniforms[k] = _bus[k];          //SUN_GLSL's horizon + cascades, by reference
      uniforms.u_waterFieldCascade0  = W.field.u_waterFieldCascade0;
      uniforms.u_waterFieldCenter    = W.field.u_waterFieldCenter;
      uniforms.u_waterFieldHalfWidth = W.field.u_waterFieldHalfWidth;
      uniforms.u_waterFieldOn        = W.field.u_waterFieldOn;
      uniforms.u_causticSunAir       = W.caustics.u_causticSunAir;
      this._mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: uniforms,
        depthTest: false,
        depthWrite: false,
        vertexShader: [
          'out vec2 vUv;',
          'void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }'
        ].join('\n'),
        fragmentShader: [
          'precision highp sampler2D;',
          'layout(location = 0) out highp vec4 wlOut;',
          _fieldGlsl(),
          SUN_GLSL,
          'uniform sampler2D u_waterFieldCascade0;',
          'uniform vec2  u_waterFieldCenter[3];',
          'uniform float u_waterFieldHalfWidth[3];',
          'uniform float u_waterFieldOn;',
          'uniform vec3  u_causticSunAir;',
          'in vec2 vUv;',
          'void main() {',
          '  wlOut = vec4(0.0, 0.0, 0.0, 1.0);',
          '  if (u_waterFieldOn < 0.5) return;',
          '  vec4 f = texture(u_waterFieldCascade0, vUv);',
          //A texel of slack on the dry side: the field's shoreline runs half way between 1 m texel
          //centres, often half a metre out from where the water meets a steep rock.
          '  float water = smoothstep(-1.5, 0.0, f.b);',
          '  if (water <= 0.0) return;',
          '  vec2 xz = u_waterFieldCenter[0] + (vUv - 0.5) * 2.0 * u_waterFieldHalfWidth[0];',
          '  vec3 L = -normalize(u_causticSunAir);',
          '  float vis = alandHorizonShadow(xz, L) * alandObjectSunShadow(vec3(xz.x, f.r, xz.y));',
          '  wlOut.rg = vec2(water * vis, water);',
          '}'
        ].join('\n')
      });
      this._camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this._scene = new THREE.Scene();
      var quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this._mat);
      quad.frustumCulled = false;
      this._scene.add(quad);
    };

    //Bake one frame and publish it. Returns false (and publishes nothing) without a field.
    P.update = function(){
      var W = ALand.runtime.TerrainMaterial.sharedWaterUniforms();
      var F = W.field;
      if(!(F.u_waterFieldOn.value > 0.5) || !F.u_waterFieldCenter.value) return false;
      var c = F.u_waterFieldCenter.value[0], hw = F.u_waterFieldHalfWidth.value[0];
      //Render through the target's own viewport and restore the host's from getViewport(): see
      //WindBendField.update for the pixel-ratio bug the other ways of doing this bought.
      var r = this.renderer;
      if(FA) FA.flush(r, true);                    //the moving objects' shadow tiles, for SUN_GLSL
      var prevTarget = r.getRenderTarget();
      var prevScissor = r.getScissorTest();
      r.getViewport(this._savedViewport);
      r.getScissor(this._savedScissor);
      r.setRenderTarget(this.target);
      r.render(this._scene, this._camera);         //three regenerates the mips on unbind
      r.setRenderTarget(prevTarget);
      r.setViewport(this._savedViewport);
      r.setScissor(this._savedScissor);
      r.setScissorTest(prevScissor);
      W.caustics.u_waterLight.value = this.target.texture;
      if(FA) FA.H.put('WATERLIGHT', this.target.texture, {dirty: true, mips: true});
      W.caustics.u_waterLightFrame.value.set(c.x, c.y, hw);
      return true;
    };

    P.dispose = function(){
      if(FA) FA.H.put('WATERLIGHT', null);
      if(this.target) this.target.dispose();
      if(this._mat) this._mat.dispose();
      var W = ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.sharedWaterUniforms
            ? ALand.runtime.TerrainMaterial.sharedWaterUniforms() : null;
      if(W){ W.caustics.u_waterLight.value = null;
             if(W.caustics.u_waterLightFrame.value) W.caustics.u_waterLightFrame.value.z = 0; }
    };
  })(R.WaterLightField.prototype);
})();
