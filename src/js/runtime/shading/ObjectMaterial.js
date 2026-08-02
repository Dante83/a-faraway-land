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
    u_alandHzOn:      {value: 0}
  };

  //Extension-registered uniforms (a-water's caustic texture, a-starry-sky's aerial-
  //perspective params...). Kept separate so we never collide with our own names.
  var _extraUniforms = {};

  //Every material we have adopted, so a later setProbeVolume/registerExtension can find
  //them. WeakSet would be tidier but we need to iterate; materials are disposed by the
  //instancer, which calls release().
  var _adopted = [];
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
      if(!this.autoCutoutScene(asset.scene)) return false;
      cfg._autoCutoutDone = true;
      //Don't override an explicit choice — this only fills in a blank.
      if(cfg.occlusion == null) cfg.occlusion = 'foliage';
      return true;
    },

    //The per-scene half, so an attached LOD level gets the same treatment as its base mesh
    //(an impostor billboard is nothing BUT alpha). Returns true if anything was converted.
    autoCutoutScene: function(scene){
      if(!scene) return false;
      var hit = false, self = this;
      scene.traverse(function(o){
        if(!o.isMesh || !o.material) return;
        var mats = Array.isArray(o.material) ? o.material : [o.material];
        for(var i = 0; i < mats.length; i++){
          var m = mats[i];
          if(!m || m.alphaTest > 0) continue;
          var tex = m.alphaMap || m.map;
          if(!self.textureHasAlpha(tex)) continue;
          m.alphaTest = 0.5;
          m.transparent = false;      //cutouts sort correctly as opaque; blending does not
          m.side = THREE.DoubleSide;  //a leaf card is seen from both faces
          m.needsUpdate = true;
          hit = true;
        }
      });
      return hit;
    },

    //Does this texture's alpha channel carry shape, rather than being uniformly opaque?
    //Sampled from a small downscale — we want "is there meaningful transparency", not an
    //exact count, and a 64² draw of a 2K atlas answers that for a fraction of the cost.
    //Returns false for anything not yet decoded, which is why the FBX path only asks after
    //its LoadingManager has settled.
    textureHasAlpha: function(tex){
      var img = tex && tex.image;
      if(!img || !img.width || !img.height) return false;
      if(typeof document === 'undefined') return false;
      try {
        var N = 64;
        var cv = document.createElement('canvas');
        cv.width = N; cv.height = N;
        var ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, N, N);
        var d = ctx.getImageData(0, 0, N, N).data;
        var clear = 0;
        for(var i = 3; i < d.length; i += 4) if(d[i] < 250) clear++;
        //A few stray soft pixels are antialiasing, not a cutout; a real foliage card is mostly
        //empty. 5% is comfortably above JPEG-ish noise and far below any plausible blade mask.
        return clear > (N * N * 0.05);
      } catch(e){
        return false;   //a tainted or undecodable canvas is not a reason to fail an import
      }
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
      if(!m || m.userData._alandAdopted) return m;
      //Only PBR materials have the irradiance/BRDF plumbing our hooks target. A basic or
      //unlit material has no lighting to extend — leave it alone rather than break it.
      if(!m.isMeshStandardMaterial && !m.isMeshPhysicalMaterial) return m;

      m.userData._alandAdopted = true;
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

        //--- fragment -------------------------------------------------------------
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', [
            '#include <common>',
            'varying vec3 vAlandWorldPos;',
            'varying vec3 vAlandWorldNormal;',
            'uniform float u_alandTime;',
            PROBE_GLSL,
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
            '  vec3 alandN = normalize(vAlandWorldNormal);',
            '  irradiance += alandProbeIrradiance(vAlandWorldPos, alandN);',
            _chunks(ext, 'objectIndirect'),
            '}'
          ].join('\n'));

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
      m.customProgramCacheKey = function(){ return 'aland-object-' + _generation; };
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
