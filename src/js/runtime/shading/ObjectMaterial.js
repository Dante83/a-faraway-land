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
//BAKED PROBES. setProbeVolume() uploads the LightBake SH grid as three half-float 3D
//textures (SHAr/SHAg/SHAb — the Unity packing: (c.x, c.y, c.z, c0) per colour channel,
//cosine convolution pre-folded by core/lights.shPackL1). The fragment then evaluates a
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
  var _bus = {
    u_alandTime:      {value: 0},
    //Baked probe volume (u_alandShOn = 0 until a bake lands → the fetch early-outs).
    u_alandShR:       {value: null},
    u_alandShG:       {value: null},
    u_alandShB:       {value: null},
    u_alandShMin:     {value: _v3()},   //vec3, world min of the probe bounds
    u_alandShInvSize: {value: _v3()},   //vec3, 1/(max-min)
    u_alandShDims:    {value: _v3()},   //vec3, probe counts per axis
    u_alandShOn:      {value: 0},       //0 = no probe volume

    //The sun's shadow, in the two halves an a-land scene splits it into. Both are OFF
    //(and free) until the director hands them over.
    //  the objects' half: EVSM cascades rasterized from the placed objects (TerrainSunCSM)
    u_alandCsmMap0:   {value: null},
    u_alandCsmMap1:   {value: null},
    u_alandCsmMap2:   {value: null},
    u_alandCsmMat0:   {value: _m4()},
    u_alandCsmMat1:   {value: _m4()},
    u_alandCsmMat2:   {value: _m4()},
    u_alandCsmSize:   {value: _v3()},
    u_alandCsmParams: {value: _v4(5.0, 1e-4, 0.2, 0.2)},
    u_alandCsmBlur:   {value: 9.0},
    u_alandCsmOn:     {value: 0},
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
    u_alandGndOn:     {value: 0}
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
  var _probesLoaded = false;   //a bake's SH atlas is uploaded (so the Preview toggle has something to show)

  //Bumped whenever the injected GLSL changes (a sibling registers a new chunk). Rides in
  //the program cache key so three recompiles instead of reusing a stale program.
  var _generation = 0;

  function _vec3(x, y, z){ return new THREE.Vector3(x, y, z); }

  //--- the injected GLSL --------------------------------------------------------------

  //Declared once in the fragment shader: the probe fetch + evaluation. Cheap enough to
  //always compile in — it early-outs on u_alandShOn.
  //THE VOLUME IS A 2D SLICE ATLAS, NOT A sampler3D. A 3D texture would need GLSL ES 3.0,
  //and MeshStandardMaterial compiles as GLSL1 — forcing every object material in the scene
  //onto glslVersion GLSL3 to save one lerp is a large blast radius for a small win (it
  //rewrites the shadow/lighting chunks' varying+gl_FragColor plumbing on every object).
  //So: the ny slices are packed left-to-right into one wide 2D texture. Hardware bilinear
  //gives us X/Z filtering inside a slice for free; we lerp between two slices by hand for
  //Y. Six fetches per fragment, GLSL1-safe, and it works on the WebGL2 context we already
  //require (half-float linear filtering is core there).
  //
  //Atlas layout: width = nx * ny (slice iy occupies columns [iy*nx, (iy+1)*nx)), height = nz.
  //Slices are stacked along Y because Y is the axis a probe grid is thinnest on.
  var PROBE_GLSL = [
    'uniform sampler2D u_alandShR;',
    'uniform sampler2D u_alandShG;',
    'uniform sampler2D u_alandShB;',
    'uniform vec3 u_alandShMin;',
    'uniform vec3 u_alandShInvSize;',
    'uniform vec3 u_alandShDims;',   // (nx, ny, nz)
    'uniform float u_alandShOn;',
    '',
    '// One slice fetch. `sy` is the integer slice index along Y. The x coordinate is',
    '// clamped to the slice INTERIOR (half a texel in from each edge) so bilinear',
    '// filtering can never bleed across into the neighbouring slice.',
    'vec4 alandShSlice(sampler2D tex, vec2 xz, float sy) {',
    '  float nx = u_alandShDims.x;',
    '  float ny = u_alandShDims.y;',
    '  float nz = u_alandShDims.z;',
    '  float col = clamp(xz.x * (nx - 1.0) + 0.5, 0.5, nx - 0.5);',
    '  float row = clamp(xz.y * (nz - 1.0) + 0.5, 0.5, nz - 0.5);',
    '  vec2 uv = vec2((sy * nx + col) / (nx * ny), row / nz);',
    '  return texture2D(tex, uv);',
    '}',
    '',
    '// Baked indirect irradiance (lux) at a world point, on a normal. The SH-L1',
    '// coefficients already carry the cosine-lobe convolution (core/lights.shPackL1),',
    '// so evaluation is one dot product per colour channel.',
    'vec3 alandProbeIrradiance(vec3 wpos, vec3 N) {',
    '  if (u_alandShOn < 0.5) return vec3(0.0);',
    '  vec3 t = clamp((wpos - u_alandShMin) * u_alandShInvSize, 0.0, 1.0);',
    '  float fy = t.y * (u_alandShDims.y - 1.0);',
    '  float y0 = floor(fy);',
    '  float y1 = min(y0 + 1.0, u_alandShDims.y - 1.0);',
    '  float fr = fy - y0;',
    '  vec4 n1 = vec4(N, 1.0);',
    '  vec4 r = mix(alandShSlice(u_alandShR, t.xz, y0), alandShSlice(u_alandShR, t.xz, y1), fr);',
    '  vec4 g = mix(alandShSlice(u_alandShG, t.xz, y0), alandShSlice(u_alandShG, t.xz, y1), fr);',
    '  vec4 b = mix(alandShSlice(u_alandShB, t.xz, y0), alandShSlice(u_alandShB, t.xz, y1), fr);',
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
  //math terrain.frag runs, in GLSL1 instead of GLSL3 (MeshStandardMaterial compiles as
  //GLSL ES 1.00, so: texture2D, not texture).
  var SUN_GLSL = [
    'uniform sampler2D u_alandCsmMap0;',
    'uniform sampler2D u_alandCsmMap1;',
    'uniform sampler2D u_alandCsmMap2;',
    'uniform mat4 u_alandCsmMat0;',
    'uniform mat4 u_alandCsmMat1;',
    'uniform mat4 u_alandCsmMat2;',
    'uniform vec3 u_alandCsmSize;',
    'uniform vec4 u_alandCsmParams;',   // expC, minVariance, lightBleed, fadeFraction
    'uniform float u_alandCsmBlur;',
    'uniform float u_alandCsmOn;',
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
    'float alandCsmSample(sampler2D map, vec3 sc) {',
    '  vec4 m = texture2D(map, sc.xy);',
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
    'float alandObjectSunShadow(vec3 wpos) {',
    '  if (u_alandCsmOn < 0.5) return 1.0;',
    '  vec3 sc0 = (u_alandCsmMat0 * vec4(wpos, 1.0)).xyz;',
    '  vec3 sc1 = (u_alandCsmMat1 * vec4(wpos, 1.0)).xyz;',
    '  vec3 sc2 = (u_alandCsmMat2 * vec4(wpos, 1.0)).xyz;',
    '  float m0 = u_alandCsmBlur / u_alandCsmSize.x;',
    '  float m1 = u_alandCsmBlur / u_alandCsmSize.y;',
    '  float m2 = u_alandCsmBlur / u_alandCsmSize.z;',
    '  if (alandCsmIn(sc0, m0)) {',
    '    float s0 = alandCsmSample(u_alandCsmMap0, sc0);',
    '    float w = alandCsmFade(sc0, m0);',
    '    if (w >= 1.0) return s0;',
    '    if (alandCsmIn(sc1, m1)) return mix(alandCsmSample(u_alandCsmMap1, sc1), s0, w);',
    '    return s0;',
    '  }',
    '  if (alandCsmIn(sc1, m1)) {',
    '    float s1 = alandCsmSample(u_alandCsmMap1, sc1);',
    '    float w = alandCsmFade(sc1, m1);',
    '    if (w >= 1.0) return s1;',
    '    if (alandCsmIn(sc2, m2)) return mix(alandCsmSample(u_alandCsmMap2, sc2), s1, w);',
    '    return s1;',
    '  }',
    '  if (alandCsmIn(sc2, m2)) {',
    '    float s2 = alandCsmSample(u_alandCsmMap2, sc2);',
    '    return mix(1.0, s2, alandCsmFade(sc2, m2));',   //past the last cascade, dissolve to lit
    '  }',
    '  return 1.0;',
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
  function _sunLitChunk(){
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
  //GLSL ES 1.00 has neither inverse() NOR transpose() (both arrived in ES 3.00), and
  //MeshStandardMaterial compiles as GLSL1 — see the PROBE_GLSL note on why forcing GLSL3 onto
  //every object in the scene is not worth it.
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

  //Patch a shader that displaces three's `transformed` (the stock object material, three's
  //depth/distance shadow materials, the clay override). Idempotent per shader object.
  function _injectConform(shader){
    if(!shader || !shader.vertexShader || shader.vertexShader.indexOf('alandConformDY') >= 0) return;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', ['#include <common>', CONFORM_DECL, CONFORM_FN].join('\n'))
      .replace('#include <project_vertex>', [CONFORM_APPLY, '#include <project_vertex>'].join('\n'));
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

    //Bolt conform onto a material we did NOT adopt — three's depth/distance shadow materials and
    //the clay viewport override. They must displace identically to the lit draw or the object and
    //its shadow (or the object and its clay silhouette) come apart.
    attachConform: function(material){
      if(!material || material.userData._alandConform) return material;
      material.userData._alandConform = true;
      var prev = material.onBeforeCompile;
      material.onBeforeCompile = function(shader, renderer){
        if(prev) prev.call(this, shader, renderer);
        _injectConform(shader);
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
      var mode = (policy && policy.mode) || 'auto';
      var at = (policy && policy.alphaTest > 0) ? policy.alphaTest : 0.5;
      //Absent means coverage — same default as ObjectLibrary.alphaOf, restated here because this
      //function is also called with a hand-built policy from the tests.
      var a2c = !(policy && policy.alphaEdge === 'hard');
      var hits = 0, self = this;
      scene.traverse(function(o){
        if(!o.isMesh || !o.material) return;
        var mats = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < mats.length; i++){
          var m = mats[i];
          if(!m) continue;
          if(mode === 'blend' || mode === 'opaque'){
            //Only walk back a cut WE made. A material the asset author shipped with an alphaTest
            //is their decision, not the heuristic's, and this setting is not aimed at it.
            if(m.userData && m.userData._alandCutout){ self.clearCutout(m, mode === 'blend'); hits++; }
            continue;
          }
          //An alphaTest the ASSET AUTHOR shipped is their decision and is left alone. One WE set
          //is ours to move when the inspector's slider moves — otherwise the cutoff would be
          //write-once and the control would appear dead after the first import.
          var ours = !!(m.userData && m.userData._alandCutout);
          if(m.alphaTest > 0 && !ours) continue;
          //Already exactly this; nothing to report. THE EDGE IS PART OF "EXACTLY THIS" — compare
          //it too, or flipping Antialiased/Hard on its own would land on a material whose
          //alphaTest hasn't moved and get skipped, and the control would look dead.
          if(ours && m.alphaTest === at && !!m.alphaToCoverage === a2c) continue;
          if(mode === 'cutout'){
            if(!m.alphaMap && !m.map) continue;
            self.applyCutout(m, at, a2c);
            hits++;
            if(report) report.push('"' + (m.name || 'material ' + i) + '" (forced by the asset setting)');
            continue;
          }
          var hist = self._alphaHistogram(m.alphaMap || m.map);
          if(!hist || !self.alphaIsCutout(hist)) continue;
          self.applyCutout(m, at, a2c);
          hits++;
          if(report){
            var t = hist.total;
            report.push('"' + (m.name || 'material ' + i) + '" (' +
              Math.round(hist.opaque / t * 100) + '% opaque / ' +
              Math.round(hist.clear / t * 100) + '% clear / ' +
              Math.round(hist.mid / t * 100) + '% soft)');
          }
        }
      });
      return hits > 0;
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
      var byName = {}, byNameCS = {};
      function tex(name, srgb){
        if(name == null || !resolve) return null;
        var cs = srgb ? SRGB : LIN, ck = name + '|' + cs;
        if(byNameCS[ck]) return byNameCS[ck];
        var base = byName[name];
        var t = base ? base.clone() : resolve(name);
        if(!t) return null;
        if(!base) byName[name] = t;
        t.colorSpace = cs;
        t.needsUpdate = true;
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
        for(k in _extraUniforms) shader.uniforms[k] = _extraUniforms[k];
        m.userData._alandShader = shader;

        //--- vertex ---------------------------------------------------------------
        //World position + world normal varyings: our chunks (and the probe fetch) are all
        //world-space, while three's own varyings are view-space.
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', [
            '#include <common>',
            'varying vec3 vAlandWorldPos;',
            'varying vec3 vAlandWorldNormal;',
            'uniform float u_alandTime;',
            //Terrain conform is a-land's own, so it goes in ahead of the sibling chunks — and
            //ahead of the objectVertex hook, so a sibling's wind sway sways the conformed base.
            CONFORM_DECL,
            CONFORM_FN,
            _chunks(ext, 'objectVertexPrelude')
          ].join('\n'))
          //project_vertex runs AFTER begin_vertex/skinning/morph/instancing have finished
          //writing `transformed`, so this is the last honest world position — and the one
          //an instanced mesh actually renders at (modelMatrix alone would miss the
          //per-instance matrix).
          .replace('#include <project_vertex>', [
            //objectVertex displaces `transformed` in LOCAL space, before it is projected.
            CONFORM_APPLY,
            _chunks(ext, 'objectVertex'),
            '#include <project_vertex>',
            '#ifdef USE_INSTANCING',
            '  vAlandWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;',
            '  vAlandWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);',
            '#else',
            '  vAlandWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
            '  vAlandWorldNormal = normalize(mat3(modelMatrix) * objectNormal);',
            '#endif'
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

        //--- fragment -------------------------------------------------------------
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', [
            '#include <common>',
            'varying vec3 vAlandWorldPos;',
            'varying vec3 vAlandWorldNormal;',
            'uniform float u_alandTime;',
            PROBE_GLSL,
            GROUND_GLSL,
            SUN_GLSL,
            _chunks(ext, 'objectPrelude')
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
            //rotate it back to world. transposeMat3 from <common>, NOT transpose() — object
            //materials compile as GLSL1, where the builtin does not exist.
            '    vec3 alandSunW = normalize(transposeMat3(mat3(viewMatrix)) * directionalLights[0].direction);',
            '    irradiance += alandGroundBounce(vAlandWorldPos, alandSunW, directionalLights[0].color);',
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

        //The sun's shadow has to go INSIDE that same chunk, not after it (see _sunLitChunk:
        //three consumes each directional light the moment it evaluates it). So expand the
        //stock chunk in place — AFTER the indirect hook above, which needs the #include line
        //to still be there to append to. The two are order-dependent, not independent.
        var sunLit = _sunLitChunk();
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
        var starry = !!(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.starryFogActive());
        return 'aland-object-' + _generation + (starry ? '-starryfog' : '-stdfog');
      };
      m.needsUpdate = true;
      _adopted.push(m);
      return m;
    },

    //Drop a disposed material from the adoption list (the instancer disposes on rebuild).
    release: function(material){
      var i = _adopted.indexOf(material);
      if(i >= 0) _adopted.splice(i, 1);
    },

    //Upload a LightBake result's probe grid as the SH-L1 slice atlas every object samples.
    //Pass null to clear (objects fall back to real-time lighting only).
    //
    //Half-float: SH coefficients are SIGNED and long-tailed (a bright bounce is hundreds
    //of lux, a dim one is hundredths), so a byte encoding would need a sign trick AND an
    //exposure. Half-float carries both honestly, and WebGL2 filters it linearly for free.
    setProbeVolume: function(bake){
      var u = _bus;
      if(u.u_alandShR.value){ u.u_alandShR.value.dispose(); u.u_alandShR.value = null; }
      if(u.u_alandShG.value){ u.u_alandShG.value.dispose(); u.u_alandShG.value = null; }
      if(u.u_alandShB.value){ u.u_alandShB.value.dispose(); u.u_alandShB.value = null; }

      var probes = bake && bake.probes, dims = bake && bake.dims;
      if(!probes || !dims || typeof THREE === 'undefined'){ u.u_alandShOn.value = 0; _probesLoaded = false; return; }
      var half = THREE.DataUtils && THREE.DataUtils.toHalfFloat;
      if(!half){ u.u_alandShOn.value = 0; _probesLoaded = false; console.warn('[ObjectMaterial] THREE.DataUtils.toHalfFloat missing — probe volume disabled'); return; }

      var nx = dims.nx | 0, ny = dims.ny | 0, nz = dims.nz | 0;
      var L = ALand.core.lights;
      //Atlas: width = nx*ny (slice iy at column offset iy*nx), height = nz. MUST match
      //alandShSlice() above — this packing and that fetch are one contract.
      var W = nx * ny, H = nz;
      var dr = new Uint16Array(W * H * 4), dg = new Uint16Array(W * H * 4), db = new Uint16Array(W * H * 4);
      var packed = new Float32Array(12);
      for(var iz = 0; iz < nz; iz++){
        for(var iy = 0; iy < ny; iy++){
          for(var ix = 0; ix < nx; ix++){
            //Bake packing: idx = ix + nx*(iy + ny*iz).
            var src = (ix + nx * (iy + ny * iz)) * L.PROBE_STRIDE_L2;
            L.shPackL1(probes, src, packed);
            var dst = ((iz * W) + (iy * nx + ix)) * 4;
            for(var c = 0; c < 4; c++){
              dr[dst + c] = half(packed[c]);
              dg[dst + c] = half(packed[4 + c]);
              db[dst + c] = half(packed[8 + c]);
            }
          }
        }
      }
      u.u_alandShR.value = _atlas(dr, W, H);
      u.u_alandShG.value = _atlas(dg, W, H);
      u.u_alandShB.value = _atlas(db, W, H);

      var mn = bake.bounds.min, mx = bake.bounds.max;
      u.u_alandShMin.value = _vec3(mn.x, mn.y, mn.z);
      u.u_alandShInvSize.value = _vec3(1 / Math.max(1e-6, mx.x - mn.x),
                                       1 / Math.max(1e-6, mx.y - mn.y),
                                       1 / Math.max(1e-6, mx.z - mn.z));
      u.u_alandShDims.value = _vec3(nx, ny, nz);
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
    setGroundLight: function(s){
      var u = _bus;
      if(!s || !s.tex){ u.u_alandGndTex.value = null; u.u_alandGndOn.value = 0; return; }
      u.u_alandGndTex.value = s.tex;
      var o = s.origin || [0, 0], e = s.extent || [1, 1];
      u.u_alandGndOrigin.value.set(o[0], o[1]);
      u.u_alandGndExtent.value.set(Math.max(1e-6, e[0]), Math.max(1e-6, e[1]));
      u.u_alandGndOn.value = 1;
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
    setSunShadow: function(s){
      var u = _bus;
      if(!s || !s.on){ u.u_alandCsmOn.value = 0; return; }
      u.u_alandCsmMap0.value = s.maps[0];
      u.u_alandCsmMap1.value = s.maps[1];
      u.u_alandCsmMap2.value = s.maps[2];
      u.u_alandCsmMat0.value.copy(s.matrices[0]);
      u.u_alandCsmMat1.value.copy(s.matrices[1]);
      u.u_alandCsmMat2.value.copy(s.matrices[2]);
      u.u_alandCsmSize.value.set(s.sizes[0], s.sizes[1], s.sizes[2]);
      u.u_alandCsmParams.value.set(s.params[0], s.params[1], s.params[2], s.params[3]);
      u.u_alandCsmBlur.value = s.blurTexels;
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
    setTime: function(t){ _bus.u_alandTime.value = t; }
  };

  function _atlas(data, w, h){
    var t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  }
})();
