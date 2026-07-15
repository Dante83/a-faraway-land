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
            _chunks(ext, 'objectVertexPrelude')
          ].join('\n'))
          //project_vertex runs AFTER begin_vertex/skinning/morph/instancing have finished
          //writing `transformed`, so this is the last honest world position — and the one
          //an instanced mesh actually renders at (modelMatrix alone would miss the
          //per-instance matrix).
          .replace('#include <project_vertex>', [
            //objectVertex displaces `transformed` in LOCAL space, before it is projected.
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
