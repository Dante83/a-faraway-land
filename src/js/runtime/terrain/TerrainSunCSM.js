//TerrainSunCSM — the sun's shadow map for OBJECTS. Cascaded, EVSM, and almost always idle.
//
//The land split, stated once (it explains every design choice below):
//
//   terrain shadowing itself  ->  HorizonShadow. A heightfield's sun visibility is a
//                                 closed-form function of (texel, azimuth, altitude), so it
//                                 is a texture lookup with no caster pass at all.
//   objects shadowing anything ->  THIS. Objects are not a heightfield and they move when
//                                 the author moves them, so they have to be rasterized.
//
//The two cover disjoint casters, so the receivers MULTIPLY them (terrain.frag's dir-light
//loop, and the chunk ObjectMaterial injects). The terrain NEVER rasterizes into a cascade:
//it would cost the whole per-frame budget to re-derive something we already know exactly,
//and its vertex-displaced heights don't survive a depth-only pass anyway.
//
//WHY IT IS ALMOST ALWAYS IDLE — the part that differs from a-water, and the reason three
//cascades at 2048² is affordable. a-water re-renders every cascade every frame because its
//casters are waves and waves never stop moving. NOTHING in an a-land CASCADE moves (what
//does move — animated, floating — is kept out and shadows from _renderMovers' tiles): the
//objects are placed, the terrain is static, and the only thing that changes is the sun (a
//slider) and the camera. So a cascade is re-rendered only when
//
//   * the sun has turned more than csm.sunEpsDeg (0.1°), or
//   * the camera has crossed one of THAT cascade's snapped texels (core/csm.fit's `key` —
//     the same snapping that stops shadow edges crawling is what tells us nothing moved), or
//   * an object was placed, moved or deleted (invalidateCasters()).
//
//WHICH of the stale cascades get re-rendered this frame is core/csm.schedule's call, and it
//is not "one, round-robin" — that was ③d, the shimmer Dante saw while dragging the sun. A
//SUN move invalidates every cascade at once, and they must all catch up in the SAME frame:
//the receiver cross-fades neighbouring cascades, so one cascade holding the old sun next to
//one holding the new tears visibly in the fade band. A CAMERA move (the snapped key) is
//sub-texel and invisible, so those still amortize one per frame, round-robin. Standing
//still, the cost is zero. Flying, it is one cascade. Dragging the sun slider, it is all
//three — three caster passes over a static object set, which is what the 4070 is for.
//
//Memory: all three cascades are 4096² RGBA32F, as THREE LAYERS OF ONE ARRAY (268 MB each,
//804 total), plus ONE blur scratch at 268 MB — about 1.07 GB. It used to be 2.95 GB, because
//cascade 2 was 8192² and the blur ping-pong is keyed by DISTINCT cascade size, so an odd size
//out cost a second scratch as large as itself.
//
//⚠⚠ ONE ARRAY, NOT THREE TARGETS, and that is why they are all one size now. terrain.frag and
//ObjectMaterial each bound three samplers for these out of a WebGL2 guarantee of sixteen; as
//layers of a sampler2DArray they cost one apiece. An array texture has a single width and
//height for every layer, so the far cascade coming down from 8192² is the PRICE of that, not
//a bonus — see core/csm.DEFAULTS.cascades for what it costs (a 1 m rock at 1 km now has half
//the texels holding its shadow on).
//
//⚠ The mip chain is now built for the WHOLE ARRAY at once (generateMipmap on a 2D_ARRAY mips
//every layer), where it used to be built per re-rendered cascade. That is not the regression
//it sounds like: three layers of 4096² is ~267 MB of mip writes, against ~357 MB the single
//8192² cascade cost on its own whenever IT was the one that moved.
//
//The math — cascade fitting, texel snapping, the EVSM moments and the Chebyshev bound —
//is NOT in this file. It is in core/csm.js, which is pure and Node-testable, and which the
//two GLSL receivers transcribe. This file is the THREE plumbing around it.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  //The layer the caster meshes live on. The light camera renders ONLY this layer, which is
  //what excludes the terrain, the sky, the gizmos and the editor's preview ghosts from the
  //caster pass without a single explicit test.
  var CASTER_LAYER = 7;
  //The hero cascade draws ONLY the registered character, and it draws him out of the same
  //scene graph rather than a private one — reparenting a SkinnedMesh detaches it from its
  //skeleton's world matrices and it casts its bind pose. `enable` rather than `set`, so his
  //layer-0 visibility in the main pass is untouched.
  var HERO_LAYER = 8;
  //Scratch for the blur's world axes — allocated once, on the first CSM built.
  var _blurRight = null, _blurUp = null;

  var BLUR_VERT = [
    'varying vec2 vUv;',
    'void main(){',
    '  vUv = position.xy * 0.5 + 0.5;',
    '  gl_Position = vec4(position.xy, 0.0, 1.0);',
    '}'
  ].join('\n');

  //Separable Gaussian, stride 1, reach = weights.length - 1 texels (4 at the defaults).
  //
  //The blur is not cosmetic: it is what gives a texel's moments a VARIANCE, and without one
  //Chebyshev collapses back into the hard depth comparison EVSM exists to avoid. But its
  //reach is ALSO the smallest caster that can still cast a shadow (core/csm.DEFAULTS
  //.blurWeights says why), so the kernel and the cascade texel size are one tuning decision,
  //not two. Generated from core/csm's weights — a hand-unrolled shader would go on quietly
  //using the old kernel after someone retuned them.
  function blurFrag(W){
    var body = ['  vec4 r = texture2D(sourceTexture, vUv) * ' + W[0].toFixed(6) + ';'];
    for(var i = 1; i < W.length; i++){
      var off = 'blurDirection * ' + i.toFixed(1);
      body.push('  r += (texture2D(sourceTexture, vUv + ' + off + ') +',
                '        texture2D(sourceTexture, vUv - ' + off + ')) * ' + W[i].toFixed(6) + ';');
    }
    return ['precision highp float;',
            'uniform sampler2D sourceTexture;',
            'uniform vec2 blurDirection;',
            'varying vec2 vUv;',
            'void main(){'].concat(body, ['  gl_FragColor = r;', '}']).join('\n');
  }

  //The same kernel, reading a LAYER of the cascade array instead of a standalone target.
  //
  //Only the FIRST of the two separable passes needs it: pass 1 reads a cascade and writes
  //the 2D scratch, pass 2 reads the scratch (an ordinary texture) and writes back into the
  //layer. The hero cascade is still a standalone 2D target and keeps blurFrag above, which
  //is why both exist rather than one replacing the other.
  //
  //GLSL3 is not a preference here: sampler2DArray does not exist in GLSL ES 1.00, so this
  //one material has to declare a version and therefore its own `in`/`out` spelling.
  var BLUR_VERT_3 = [
    'out vec2 vUv;',
    'void main(){',
    '  vUv = position.xy * 0.5 + 0.5;',
    '  gl_Position = vec4(position.xy, 0.0, 1.0);',
    '}'
  ].join('\n');

  function blurFragArray(W){
    var body = ['  vec4 r = texture(sourceArray, vec3(vUv, u_layer)) * ' + W[0].toFixed(6) + ';'];
    for(var i = 1; i < W.length; i++){
      var off = 'blurDirection * ' + i.toFixed(1);
      body.push('  r += (texture(sourceArray, vec3(vUv + ' + off + ', u_layer)) +',
                '        texture(sourceArray, vec3(vUv - ' + off + ', u_layer))) * ' + W[i].toFixed(6) + ';');
    }
    return ['precision highp float;',
            'precision highp sampler2DArray;',
            'uniform sampler2DArray sourceArray;',
            'uniform vec2 blurDirection;',
            'uniform float u_layer;',
            'in vec2 vUv;',
            'out vec4 fragColor;',
            'void main(){'].concat(body, ['  fragColor = r;', '}']).join('\n');
  }

  //The "nothing is here" baseline: the moments of the far plane, painted over the target
  //before the casters draw.
  //
  //WHY A QUAD AND NOT A CLEAR COLOUR. renderer.clear() puts the moments through the
  //renderer's premultiplied-alpha path, which multiplies the clear RGB by the clear ALPHA —
  //and our alpha IS a moment (exp(-2c) ~ 4.5e-5), so the baseline collapses from
  //(148, 22026, -0.0067, 4.5e-5) to very nearly ZERO. Pure-baseline texels survive that
  //(the M1 < 1 guard reads them as lit), but the BLUR then mixes that bogus near-zero into
  //every texel near a silhouette, dragging their M1 BELOW the true occluder depth — which
  //reads as a shadow far darker than the real one, ringed around a core that leaks light.
  //That is exactly the hollow, rimmed pot shadow Dante photographed. A quad writes the
  //moments we actually mean, with no blending and no alpha in the path.
  //
  //AND WHY IT IS NOT A CONSTANT ANY MORE (2026-08-26). The far plane is the wrong baseline: the
  //blur mixes it into every texel near a silhouette, the mean is exponential, and exp(c*1) = 148
  //buries any real occluder — so the receiver reads FULLY LIT until ~90% of its kernel is
  //covered and the shadow edge is a cliff with no penumbra to filter. See core/csm.groundFillZ
  //for the measured response and the derivation; here it is enough to know that the baseline is
  //now the depth of a plane just under the terrain, that a plane's depth is an exact linear ramp
  //in vUv.y because C.basis makes `right` horizontal, and that `u_fillOn` 0 restores the old
  //constant EXACTLY (the fallback whenever the caller supplies no ground floor).
  var FILL_FRAG = [
    'precision highp float;',
    'uniform vec4 u_moments;',
    'uniform vec3 u_fillZ;',
    'uniform float u_fillS;',
    'uniform float u_fillOn;',
    'uniform float u_expC;',
    'varying vec2 vUv;',
    'void main(){',
    '  if (u_fillOn < 0.5) { gl_FragColor = u_moments; return; }',
    //zc at the centre plus a gradient per image axis: exact for any plane, because the light
    //camera is orthographic and a parallel ray family meets a plane in an affine map.
    '  float z = u_fillZ.x + u_fillZ.y * (vUv.x - 0.5)',
    '                      + u_fillZ.z * (vUv.y - 0.5);',
    //⚠⚠ A PLANE IN FRONT OF THE SLAB MUST READ AS *NO OCCLUDER*, NOT AS ONE AT THE NEAR PLANE.
    //This used to clamp to [0,1], and clamping a too-high plane to 0 puts the baseline at the
    //near plane — nearer the light than every receiver in the cascade — so the WHOLE CASCADE
    //goes black. That is a full-area flash on any transient that lifts the plane (Dante,
    //2026-08-26: "moving the camera causes csm 0 to flip black momentarily"). The honest
    //reading of a baseline the receivers are all behind is "nothing is here": the far-plane
    //constant. The fill may soften a shadow or miss one; it may never invent one.
    '  if (z <= 0.0) { gl_FragColor = u_moments; return; }',
    '  z = min(z, 1.0);',
    //...and the spread has to stay inside the slab for the same reason, at both ends.
    '  float sp = min(u_fillS, min(z, 1.0 - z));',
    //THE SPREAD, and it is the safety valve, not a softening knob — core/csm.fillMoments says
    //why. Writing an EXACT plane makes a receiver in a dip the grid stepped over read fully
    //black; writing the plane +/- the grid's own uncertainty makes it darken gradually instead.
    //Written as the two-point mean it actually is, NOT as cosh(): this material carries no
    //glslVersion, so it compiles as GLSL ES 1.00, where cosh does not exist (a WebGL2 context
    //does not change that — three only emits ES 3.00 for THREE.GLSL3 materials).
    '  float za = z + sp;',
    '  float zb = z - sp;',
    '  float pa = exp(u_expC * za), pb = exp(u_expC * zb);',
    '  float na = -exp(-u_expC * za), nb = -exp(-u_expC * zb);',
    '  gl_FragColor = vec4(0.5 * (pa + pb), 0.5 * (pa * pa + pb * pb),',
    '                      0.5 * (na + nb), 0.5 * (na * na + nb * nb));',
    '}'
  ].join('\n');

  //The caster. Writes the four warped moments instead of a depth (see core/csm.js).
  //
  //INSTANCING: three defines USE_INSTANCING from the OBJECT (renderer.js reads
  //object.isInstancedMesh), not from the material, and its prefix declares
  //`attribute mat4 instanceMatrix` for us — so a plain ShaderMaterial casts correctly for
  //an InstancedMesh as long as it applies that matrix itself. Every a-land caster is an
  //InstancedMesh; forget this line and every object casts its shadow from the origin.
  //
  //CUTOUT: a tree is a few hundred alpha-cut quads. Rasterized opaquely it casts the
  //shadow of a box, which is exactly the bug the light bake had ([[light-bake-foliage-
  //occlusion]]) — so the caster carries the source material's map and alphaTest and
  //discards, and leaf shadows come out leaf-shaped.
  //CONFORM: an object whose bottom vertices are bent onto the ground by the vertex shader must
  //be bent HERE too, or it casts the shadow of the flat-bottomed mesh it no longer is. This
  //shader builds its own world position, so it can add the displacement straight to world Y —
  //no conversion back to local space, unlike the passes that go through three's `transformed`.
  //The math itself comes from ObjectMaterial, which owns the single copy (spliced in below).
  //SKINNED CASTERS. Everything a-land places itself is rigid, so this shader transformed
  //`position` by the model matrix alone. A skinned caster down that path casts its BIND POSE
  //— an A-posed silhouette gliding along under a character who is visibly walking. three
  //supplies USE_SKINNING, the skinIndex/skinWeight attributes and the bone-texture uniforms
  //automatically for any SkinnedMesh drawn with a (non-raw) ShaderMaterial, so deforming here
  //costs three stock chunks, and nothing at all for the rigid casters: their branches compile
  //out and `transformed` folds back to `position`.
  var CASTER_VERT = [
    '#include <skinning_pars_vertex>',
    'void main(){',
    '  #ifdef ALAND_CUTOUT',
    '    vAlandUv = uv;',
    '  #endif',
    '  vec3 transformed = vec3(position);',
    '  #include <skinbase_vertex>',
    '  #include <skinning_vertex>',
    '  #ifdef USE_INSTANCING',
    '    mat4 alandCM = modelMatrix * instanceMatrix;',
    '    vec4 alandWP = alandCM * vec4(transformed, 1.0);',
    '    alandWP.y += alandConformDY(alandWP, alandCM);',
    //AFTER the conform lift and BEFORE the projection, which is where the lit pass puts it too.
    //A shadow that does not sway with its tree is worse than a tree that does not sway: the
    //shadow is what tells you the motion is fake.
    '    #ifdef ALAND_WIND',
    '      alandWP.xyz = alandWindCaster(alandWP.xyz, alandCM);',
    '    #endif',
    '    gl_Position = projectionMatrix * viewMatrix * alandWP;',
    '  #else',
    '    gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(transformed, 1.0);',
    '  #endif',
    //A faded caster has to shed the SAME pixels its lit draw sheds, or a tree dissolving at the
    //draw distance leaves a whole shadow lying on the ground under nothing. Same attribute, same
    //screen-space dither, so the two agree pixel for pixel.
    'ALAND_FADE_VERTEX',
    '}'
  ].join('\n');

  //ObjectMaterial's conform declarations + function, or harmless stubs when it hasn't loaded
  //(headless tests, a trimmed dist). Resolved at material-build time, not at file load, because
  //script order between runtime/terrain and runtime/shading is not guaranteed.
  function _conformGlsl(){
    var OM = ALand.runtime && ALand.runtime.ObjectMaterial;
    if(OM && OM.CONFORM_FN) return OM.CONFORM_DECL + '\n' + OM.CONFORM_FN;
    return ['#ifdef USE_INSTANCING',
            'float alandConformDY(vec4 wp, mat4 m){ return 0.0; }',
            '#endif'].join('\n');
  }

  //ObjectMaterial's wind declarations + the generated library, or nothing at all.
  //
  //⚠ RETURNS EMPTY WHEN THE LIBRARY IS ABSENT, and the caller must then NOT define ALAND_WIND —
  //unlike conform and fade, there is no harmless stub worth writing here, because the stub would
  //be a second copy of windBendPlantW and this repo has already lost an afternoon to exactly
  //that (see WIND.md: "dead code costs a compile, a second copy of a law costs an afternoon").
  //A caster with no wind library simply casts an unbent shadow, which is what it did before.
  function _windGlsl(){
    var OM = ALand.runtime && ALand.runtime.ObjectMaterial;
    if(!OM || !OM.WIND_DECL || !OM.windLib) return '';
    var lib = OM.windLib();
    if(!lib) return '';
    return OM.WIND_DECL + '\n' + lib + '\n' + OM.WIND_CASTER;
  }

  //ObjectMaterial's fade declarations, or stubs that cut nothing. Same resolve-at-build-time
  //reasoning as _conformGlsl: a trimmed dist or a headless test may have no ObjectMaterial, and
  //the safe way to be missing it is to draw the whole caster.
  function _fadeGlsl(part){
    var OM = ALand.runtime && ALand.runtime.ObjectMaterial;
    if(OM && OM.FADE_DECL){
      if(part === 'declVert') return OM.FADE_DECL;      //varying + the instanced attribute
      if(part === 'declFrag') return OM.FADE_VARYING;   //varying only — see the ⚠ on FADE_VARYING
      if(part === 'vertex') return OM.FADE_VERTEX;
      return OM.FADE_FRAGMENT;
    }
    if(part === 'declVert' || part === 'declFrag') return 'varying float vAlandFadeCut;';
    if(part === 'vertex') return 'vAlandFadeCut = 0.0;';
    return '';
  }

  var CASTER_FRAG = [
    'precision highp float;',
    'uniform float u_expC;',
    //(k, slopeClamp, constant) — see core/csm.DEFAULTS.casterBias and C.casterBias, which this
    //transcribes. The ground baseline mesh gets k=0 here: it already carries its own offset.
    'uniform vec3 u_casterBias;',
    'void main(){',
    '  #ifdef ALAND_CUTOUT',
    //ALAND_ALPHA_CH is `a` (the diffuse map's alpha) or `g` (an alphaMap — three reads
    //alphaMap's GREEN channel, and a caster that reads .a there discards everything).
    '    if (texture2D(u_alphaMap, vAlandUv).ALAND_ALPHA_CH < u_alphaCutoff) discard;',
    '  #endif',
    'ALAND_FADE_FRAGMENT',
    '  float z = gl_FragCoord.z;',            //ortho camera: gl_FragCoord.z is linear in depth
    //THE SLOPE-SCALED BIAS. A texel stores ONE depth for its whole footprint, so on a surface
    //tilted in light space the stored value is up to half a texel of slope nearer the light
    //than the receiver reading it back — and the surface shadows itself. dFdx/dFdy of
    //gl_FragCoord.z is exactly "depth change per texel", because the shadow map IS the raster
    //grid, so u_casterBias.x is a pure texel count and needs no scaling by cascade or sun.
    //⚠ THE CLAMP IS LOAD-BEARING: with side:DoubleSide on thin cloth a derivative taken across
    //a SILHOUETTE spans two surfaces and reports a slope that is not a slope.
    '  float slope = min(max(abs(dFdx(z)), abs(dFdy(z))), u_casterBias.y);',
    //Clamp to 1.0: a caster pushed past the far plane would wrap to a near depth and shadow
    //the entire cascade — much louder than the acne this is here to fix.
    '  z = clamp(z + u_casterBias.x * slope + u_casterBias.z, 0.0, 1.0);',
    '  float pos = exp(u_expC * z);',
    '  float neg = -exp(-u_expC * z);',
    '  gl_FragColor = vec4(pos, pos * pos, neg, neg * neg);',
    '}'
  ].join('\n');

  var CUTOUT_VERT_DECL = ['varying vec2 vAlandUv;'].join('\n');
  var CUTOUT_FRAG_DECL = ['varying vec2 vAlandUv;',
                          'uniform sampler2D u_alphaMap;',
                          'uniform float u_alphaCutoff;'].join('\n');

  var SunCSM = function(opts){
    opts = opts || {};
    var C = ALand.core.csm;

    this.scene = opts.scene || null;
    //fn(x, z) -> world ground height, or NON-FINITE where nothing is streamed. The ground
    //baseline mesh is built from this; without it the far-plane constant stands, which is the
    //behaviour every embedder had before it existed.
    //⚠ IT MUST ANSWER NaN ON A MISS, not 0 — see _groundMesh.
    this.heightAt = opts.heightAt || null;
    //Returns the current caster meshes. Called only when the caster set is invalidated.
    this.casterProvider = opts.casterProvider || function(){ return []; };
    //Returns the director's live CDLODPatch list, for the terrain caster pass. Each entry needs
    //`.mesh` and `.material` (the bare ShaderMaterial, whose userData carries the caster twin).
    //Absent, the terrain casts nothing and the baselines below stand as they were.
    this.patchProvider = opts.patchProvider || null;
    //fn(camPos, cfg, tiledWind) -> the objects moving on their own, in range (ObjectInstancer
    //.collectMovers). They are NOT cascade casters; see _renderMovers.
    this.moverProvider = opts.moverProvider || null;

    this.cfg = {};
    var d = C.DEFAULTS, k;
    for(k in d) if(d.hasOwnProperty(k)) this.cfg[k] = d[k];
    for(k in opts) if(opts.hasOwnProperty(k) && opts[k] !== undefined && this.cfg.hasOwnProperty(k)) this.cfg[k] = opts[k];
    //A page can pick the storage before a-land builds its CSM (it is fixed at allocation).
    if(typeof window !== 'undefined' && window.ALAND_CSM_STORAGE) this.cfg.storage = window.ALAND_CSM_STORAGE;
    var momentType = (this.cfg.storage === 'half') ? THREE.HalfFloatType : THREE.FloatType;
    this._momentType = momentType;
    //⚠ THE LOOP ABOVE IS A SHALLOW COPY. `casterBias` is the only object-valued default, so
    //without this every SunCSM shares one, and csmTune on any instance writes core/csm.DEFAULTS
    //for the whole page — including the next world loaded.
    //⚠ SAME TRAP AS casterBias BELOW: `cfg` is a SHALLOW copy of DEFAULTS, and `hero` is an
    //object, so two SunCSM instances (the editor's and a runtime's) would share one and
    //csmTune on either would move both. Copy it.
    var _h = this.cfg.hero || C.DEFAULTS.hero;
    this.cfg.hero = {mapSize: _h.mapSize, fitScale: _h.fitScale, pad: _h.pad,
                     extentStep: _h.extentStep, minExtent: _h.minExtent,
                     maxExtent: _h.maxExtent, slabPad: _h.slabPad,
                     selfBiasScale: _h.selfBiasScale};
    //Off until a character is registered — see setHero.
    this.hero = null;
    this._heroPublish = false;
    var _mv = this.cfg.movers || C.DEFAULTS.movers, _mk, _mc = {};
    for(_mk in C.DEFAULTS.movers) _mc[_mk] = (_mv[_mk] != null) ? _mv[_mk] : C.DEFAULTS.movers[_mk];
    this.cfg.movers = _mc;
    this._movers = null;          //built when the world first has one (_moverSetup)
    this.cfg.casterBias = {k: this.cfg.casterBias.k,
                           slopeClamp: this.cfg.casterBias.slopeClamp,
                           constant: this.cfg.casterBias.constant};

    this.enabled = opts.enabled !== false;
    this.relief = opts.relief || 0;          //half-range of terrain height in the world, metres
    //fn(centreX, centreZ, extent) -> LOCAL half-relief (m) of the terrain a cascade of this
    //extent covers around that point. The near cascade covers 48 m of ground and wants a
    //shallow, high-precision slab; the far one covers the whole hillside and wants the deep
    //one. Without a provider we fall back to the world relief for every cascade (the ③e bug).
    this.reliefProvider = opts.reliefProvider || null;
    //The depth pad, sized to the tallest ACTUAL caster on the next rebuild (see
    //_rebuildCasters). Starts at the worst-case fallback so the first render before any
    //rebuild still over-covers rather than clips.
    this._casterPad = this.cfg.slabPad;

    //THREE cascades, not N: both receivers declare three samplers (a sampler array must be
    //indexed by a constant in GLSL ES, so the fetch is an unrolled if-chain either way).
    //Change the count here and you are changing the shaders too.
    if(this.cfg.cascades.length !== 3){
      console.warn('[TerrainSunCSM] the receivers expect exactly 3 cascades; got ' +
                   this.cfg.cascades.length + ' — falling back to the defaults.');
      this.cfg.cascades = C.DEFAULTS.cascades;
    }

    //⚠⚠ ONE ARRAY FOR ALL THREE CASCADES, so a receiver spends ONE texture unit on the sun
    //instead of three. An array texture has a single width and height for every layer, so
    //this is also the thing that forces cfg.cascades to agree on mapSize -- checked here
    //rather than discovered as a silently wrong-sized shadow.
    var arraySize = this.cfg.cascades[0].mapSize;
    for(var q = 1; q < this.cfg.cascades.length; q++){
      if(this.cfg.cascades[q].mapSize !== arraySize){
        console.warn('[TerrainSunCSM] cascades must share one mapSize to live in a texture '
                   + 'array (got ' + this.cfg.cascades.map(function(c){ return c.mapSize; }).join('/')
                   + ') — using ' + arraySize + ' for all of them.');
        this.cfg.cascades[q] = {extent: this.cfg.cascades[q].extent, mapSize: arraySize};
      }
    }
    //⚠⚠ THE OPTIONS BELOW DO NOT REACH THE TEXTURE. WebGLArrayRenderTarget's constructor
    //replaces this.texture with a fresh DataArrayTexture carrying ITS defaults (RGBA8,
    //NearestFilter), discarding every pixel property passed here. They are set by hand
    //underneath, and the comments are kept with them because they are still the reasons.
    //Getting this wrong would clamp EVSM moments -- which reach exp(expC) ~ 148 -- into an
    //8-bit 0..1 attachment, i.e. every shadow wrong and nothing logged.
    //See TileTextureArray's banner; it cost a day there first.
    this._csmArray = new THREE.WebGLArrayRenderTarget(arraySize, arraySize,
                                                      this.cfg.cascades.length, {
        depthBuffer: true,               //casters still z-test against each other
        stencilBuffer: false
    });
    {
      var ct = this._csmArray.texture;
      ct.format = THREE.RGBAFormat;
      ct.type = momentType;
        //EVSM WANTS to be filtered: the warp is monotonic, so a bilinear blend of moments
        //is a valid moment — and so, for exactly the same reason, is a MIP of them. That is
        //what makes contact hardening cheap here: a mip is a legitimately wider average of
        //the moments, so the variable-width filter a growing penumbra needs costs one
        //textureLod instead of a kernel. Trilinear so the penumbra can grow continuously
        //rather than popping between levels.
      ct.minFilter = THREE.LinearMipmapLinearFilter;
      ct.magFilter = THREE.LinearFilter;
      ct.wrapS = THREE.ClampToEdgeWrapping;
      ct.wrapT = THREE.ClampToEdgeWrapping;
      ct.colorSpace = THREE.NoColorSpace;
        //TRUE for the ALLOCATION, not because three should decide when. three sizes the
        //texture's immutable storage from this flag — texStorage2D with one level when it
        //is false — so leaving it off does not merely skip auto-generation, it makes the
        //texture mipmap-INCOMPLETE and every sample through a mipmap filter returns
        //garbage. (It looked right until the first fragment asked for lod > 0, then the
        //shadow collapsed into a hard blob.) The chain is still rebuilt by hand after the
        //BLUR — three would only auto-generate for the caster pass, one step too early.
      ct.generateMipmaps = true;
    }

    this.cascades = [];
    for(var i = 0; i < this.cfg.cascades.length; i++){
      var cc = this.cfg.cascades[i];
      var cam = new THREE.OrthographicCamera(-cc.extent * 0.5, cc.extent * 0.5,
                                              cc.extent * 0.5, -cc.extent * 0.5, 1, 1000);
      cam.matrixAutoUpdate = false;
      cam.layers.set(CASTER_LAYER);
      this.cascades.push({
        //`target` is the shared array and `layer` is which slice is this cascade's, so every
        //`setRenderTarget(c.target, c.layer)` below reads the way it used to.
        cfg: cc, target: this._csmArray, layer: i, camera: cam,
        matrix: new THREE.Matrix4(),
        key: null,                       //snapped-lattice key of the last render
        sun: null,                       //sun direction of the last render
        rendered: false
      });
    }

    //The blur ping-pong: ONE PER DISTINCT CASCADE SIZE, not one sized to the largest.
    //
    //Both blur passes address the target in UV, so a mismatched intermediate does not draw
    //garbage — it silently RESAMPLES. Blurring a 2048² cascade through a 4096² scratch runs
    //it 2048 → (bilinear up) 4096 → (bilinear down) 2048, and those two extra bilinear taps
    //widen the effective kernel by about half a texel. The blur reach is the smallest caster
    //that can cast a shadow (core/csm.DEFAULTS.blurWeights), so "the kernel is quietly wider
    //than the one we tuned" is not cosmetic here — it is the ③d bug, one cascade over.
    //Cascades sharing a size share a scratch target; they are never blurred simultaneously.
    this._blurs = {};
    for(var m = 0; m < this.cascades.length; m++){
      var sz = this.cascades[m].cfg.mapSize;
      if(this._blurs[sz]) continue;
      this._blurs[sz] = new THREE.WebGLRenderTarget(sz, sz, {
        format: THREE.RGBAFormat, type: this._momentType,
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        depthBuffer: false, stencilBuffer: false, generateMipmaps: false
      });
    }

    this._blurMat = new THREE.ShaderMaterial({
      uniforms: {sourceTexture: {value: null}, blurDirection: {value: new THREE.Vector2()}},
      vertexShader: BLUR_VERT, fragmentShader: blurFrag(this.cfg.blurWeights),
      depthTest: false, depthWrite: false
    });
    //Pass 1 of a CASCADE blur reads out of the array; everything else reads a 2D texture.
    this._blurMatArr = new THREE.ShaderMaterial({
      uniforms: {sourceArray: {value: this._csmArray.texture},
                 blurDirection: {value: new THREE.Vector2()},
                 u_layer: {value: 0}},
      vertexShader: BLUR_VERT_3, fragmentShader: blurFragArray(this.cfg.blurWeights),
      glslVersion: THREE.GLSL3,
      depthTest: false, depthWrite: false
    });
    this._blurMeshArr = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this._blurMatArr);
    this._blurSceneArr = new THREE.Scene();
    this._blurSceneArr.add(this._blurMeshArr);
    this._blurScene = new THREE.Scene();
    this._blurCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._blurScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this._blurMat));

    //The far-plane prefill (see FILL_FRAG): the honest "no occluder here" baseline.
    this._fillMat = new THREE.ShaderMaterial({
      uniforms: {u_moments: {value: new THREE.Vector4()},
                 u_fillZ: {value: new THREE.Vector3(1, 0, 0)},
                 u_fillS: {value: 0},
                 u_fillOn: {value: 0},
                 u_expC: {value: this.cfg.expC}},
      vertexShader: BLUR_VERT, fragmentShader: FILL_FRAG,
      depthTest: false, depthWrite: false
    });
    this._fillScene = new THREE.Scene();
    this._fillScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this._fillMat));

    //light clip [-1,1] -> texture UV [0,1] + depth [0,1]
    this._texSpace = new THREE.Matrix4().set(0.5, 0.0, 0.0, 0.5,
                                             0.0, 0.5, 0.0, 0.5,
                                             0.0, 0.0, 0.5, 0.5,
                                             0.0, 0.0, 0.0, 1.0);

    this._recomputeClear();

    this._casters = [];        //{mesh, mat}
    this._castersDirty = true;
    this._next = 0;            //round-robin cursor
    this._sunDir = new THREE.Vector3(0, 1, 0);
    this._on = false;

    this._tmpPivot = new THREE.Vector3();
    if(!_blurRight){ _blurRight = new THREE.Vector3(); _blurUp = new THREE.Vector3(); }
    this._tmpCam = new THREE.Vector3();
  };

  var _heroAnchor = new THREE.Vector3();
  SunCSM.CASTER_LAYER = CASTER_LAYER;
  SunCSM.HERO_LAYER = HERO_LAYER;

  //The far-plane moments (z = 1), pushed to the prefill quad.
  SunCSM.prototype._recomputeClear = function(){
    var m = ALand.core.csm.moments(1.0, this.cfg.expC);
    this._fillMat.uniforms.u_moments.value.set(m[0], m[1], m[2], m[3]);
    //The ground-plane path warps per fragment, so it needs the exponent too — and it has to
    //stay in step with the casters and both receivers or every shadow reads fully lit/black.
    this._fillMat.uniforms.u_expC.value = this.cfg.expC;
  };

  //The object world changed (placed / moved / deleted / asset reloaded). Cheap: the caster
  //list is rebuilt lazily on the next render, and every cascade is marked for re-render.
  SunCSM.prototype.invalidateCasters = function(){
    this._castersDirty = true;
    for(var i = 0; i < this.cascades.length; i++) this.cascades[i].rendered = false;
  };

  //The caster SET is unchanged but the casters MOVED — a terrain sculpt re-drops every object
  //onto the new ground, and a conformed object's vertices shift with it. The cascades have to be
  //re-rendered or the shadows stay on the old ground, but the caster list and its materials are
  //still good, so skip the rebuild (which disposes and re-creates a material per caster and is
  //far too heavy for the per-pointermove re-drops the erase preview does).
  //
  //`through` limits it to cascades 0..through. A terrain sculpt moves casters at every
  //distance and wants them all (the default). A single moving caster near the camera —
  //an avatar — lives entirely inside the near cascade, and re-rendering the 1024 m far
  //cascade every frame for a 1.25 m body is pure cost for a shadow nobody can resolve
  //at that range. Being able to say "just the near one" is what makes a caster that moves
  //EVERY FRAME affordable at all.
  //
  //⚠ A PARTIAL INVALIDATION SETS `forced`, NOT `rendered = false`, for the same reason
  //invalidateTerrain clears the key: `rendered = false` reads as `sunOld` in render(), and the
  //sun's escalation then renders EVERY stale cascade in that frame. An avatar invalidates
  //cascade 0 every frame, and cascades 1 and 2 are key-stale on most frames of camera motion,
  //so "just the near one" was in practice "all three, every frame" — measured on greenfield at
  //~11 cascade passes a frame, ~23 ms of GPU at 4K. A forced cascade renders this frame,
  //unconditionally and without dragging the others along; they keep their round-robin.
  //
  //It also marks the caller as the hero's REFRESHER: something that will call render() again
  //after it has posed its casters (land-terrain's refreshSunShadows). render() then leaves the
  //hero pass to that call instead of drawing it twice a frame, once with last frame's pose.
  SunCSM.prototype.invalidateShadows = function(through){
    var n = this.cascades.length, i;
    if(through == null || through >= n - 1){
      for(i = 0; i < n; i++) this.cascades[i].rendered = false;
      return;
    }
    for(i = 0; i <= through; i++) this.cascades[i].forced = true;
    this._refreshThrough = through;
    this._refreshPending = true;
    this._refresherAge = 0;
  };

  //THE DRAWN TERRAIN CHANGED — a tile streamed in, a patch took a new node or lod. Only the
  //cascades that rasterize terrain care, and only their CONTENT is stale, not their fit.
  //
  //⚠ IT CLEARS THE KEY, NOT `rendered`, AND THAT IS THE WHOLE POINT. `rendered = false` reads
  //as `sunOld` in tick(), which sets `sunStale`, which tells C.schedule to render EVERY stale
  //cascade in the same frame (right for a sun move: the receiver cross-fades neighbours and
  //mismatched cascades tear in the fade band). Terrain streaming has no such constraint and
  //fires in bursts, so borrowing the sun's escalation would re-render the far cascade every
  //frame a tile lands. A null key is stale in the ordinary way: one cascade per frame,
  //round-robin, which is what the amortizer is for.
  //`only` (optional) limits it to one cascade -- the director's morph gate decides per cascade.
  SunCSM.prototype.invalidateTerrain = function(only){
    for(var i = 0; i < this.cascades.length; i++){
      if(only != null && i !== only) continue;
      if(this._terrainCasterCovers(this.cascades[i])) this.cascades[i].key = null;
    }
  };

  //WHICH OBJECTS DRAW CHANGED, NOT WHERE THEY ARE — the instancer re-culled for a camera that
  //turned or moved, and some instance counts changed. Every cascade may hold one of them, so
  //every key goes, but as content staleness: one cascade per frame, round-robin, exactly like
  //invalidateTerrain. The sun-style `rendered = false` it used to borrow re-rendered all three
  //4096² cascades on every frame the camera swung — measured on greenfield at 1 frame in 4
  //while orbiting at a walk.
  //
  //⚠ AND RATE-LIMITED. A walking or turning camera re-culls some asset almost every frame, so
  //clearing keys here kept a 4096² cascade re-rendering on ~every frame of motion (measured: 9
  //-> 18 ms of cascade GPU while turning at 4K). A re-cull changes which objects at the frustum
  //edge or the draw distance cast, and a shadow arriving a few frames late there is invisible,
  //so it marks the cascades `objectsDirty` and render() honours that no more often than
  //OBJECT_REFRESH_FRAMES << cascade index: 4 frames for the near cascade, 16 for the 1 km one.
  SunCSM.prototype.invalidateObjects = function(){
    for(var i = 0; i < this.cascades.length; i++) this.cascades[i].objectsDirty = true;
  };

  SunCSM.prototype.setEnabled = function(on){
    this.enabled = !!on;
    if(this.enabled) this.invalidateCasters();
  };

  SunCSM.prototype._rebuildCasters = function(){
    var i;
    //Drop the old caster materials (the meshes themselves belong to the instancer).
    for(i = 0; i < this._casters.length; i++){
      this._casters[i].mesh.layers.disable(CASTER_LAYER);
      this._casters[i].mat.dispose();
    }
    this._casters.length = 0;
    this._dropMoverMaterials();      //an asset's materials may have changed too; rebuilt on use

    var meshes = this.casterProvider() || [];
    for(i = 0; i < meshes.length; i++){
      var mesh = meshes[i];
      if(!mesh || !mesh.isMesh) continue;
      mesh.layers.enable(CASTER_LAYER);
      //WHAT THE MESH IS CURRENTLY WEARING IS NOT ALWAYS WHAT IT LOOKS LIKE. A viewport view
      //mode can swap a whole different material onto a caster — the editor's Solid/clay
      //override is the one that exists today — and _casterMaterial reads the SILHOUETTE out of
      //that material (its alphaMap/map and alphaTest). Clay carries no maps, so a rebuild that
      //happened to land while Solid was active gave every tree a crate-shaped shadow, and it
      //stayed wrong after switching back, because nothing invalidates the casters on a view
      //change. `_alandShadowSourceMat` is the swapper's way of saying "this is the material
      //that describes my shape" — see bridge.js applyViewMode, the other half of this pair.
      var ud = mesh.userData;
      this._casters.push({mesh: mesh, mat: this._casterMaterial((ud && ud._alandShadowSourceMat) || mesh.material)});
    }

    //SIZE THE DEPTH PAD TO THE TALLEST CASTER THAT ACTUALLY EXISTS, not the 64 m worst case
    //(③e). The pad is how far the slab reaches above the terrain to hold a caster, and a slab
    //that reaches 64 m up for a sequoia the scene doesn't have crushes EVSM depth precision
    //for the 2 m rock it does — near noon that shows as a blocky contact shadow. setFromObject
    //gives the world-space box (instances and transforms included), so this can't under-reach
    //a real caster; +2 m of slack, and the fallback if we somehow measured nothing.
    //ObjectInstancer stamps the height it already knows (the asset's vertical span times its
    //tallest instance's scale) onto every mesh it builds. Prefer that: Box3.setFromObject on an
    //InstancedMesh triggers computeBoundingBox, which walks and decomposes EVERY instance matrix
    //in the buffer — so on a scattered field this loop cost more than the shadow pass it sizes.
    //Anything not built by the instancer (RouteMeshBuilder's bent kit pieces) still gets measured.
    //...and record WHERE it is, so the pad can be asked per cascade rather than globally.
    //relief already went local per cascade (③e); the pad was the last term still sized by
    //the whole world, so a 20 m tree anywhere set the near cascade's slab even when the
    //only thing in it was a boy and some grass. Bounds are computed once per REBUILD, not
    //per frame — the cost the comment above warns about is paid here and nowhere else, and
    //a caster whose extent cannot be determined stays global, which is what it did before.
    var pad = 0, box = this._tmpBox || (this._tmpBox = new THREE.Box3());
    for(i = 0; i < this._casters.length; i++){
      var caster = this._casters[i];
      var mesh = caster.mesh;
      var known = mesh.userData && mesh.userData._alandCasterHeight;
      var h;
      box.setFromObject(mesh);
      var empty = box.isEmpty();
      if(known > 0){
        h = known;
      } else {
        if(empty) continue;
        h = box.max.y - box.min.y;
      }
      if(!isFinite(h)) continue;
      caster.height = h;
      caster.bounds = empty ? null
        : {minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z};
      if(h > pad) pad = h;
    }
    //The global pad stays as the fallback: it is what a cascade gets when every caster in
    //it is unbounded, and what the whole map gets if this ever runs before bounds exist.
    this._casterPad = pad > 0 ? pad + 2.0 : this.cfg.slabPad;

    this._castersDirty = false;
  };

  //One EVSM caster material per caster mesh, carrying that mesh's cutout so foliage casts
  //foliage-shaped shadows. Built once per mesh (a rebuild disposes them).
  //THE GROUND BASELINE IS A CASTER MATERIAL WITH THE BIAS TURNED OFF, and that is deliberate.
  //It already sits `bias` metres behind the ground ALONG THE LIGHT (GROUND_BIAS_PER_M, sized to
  //the mesh-vs-drawn-terrain mismatch and priced in metres of lost shadow by groundStats.
  //shadowLostM). Stacking the slope-scaled acne bias on top would double-count and walk straight
  //back into the peter-pan that rounds 10c-15 closed. Different quantity, different reason.
  SunCSM.prototype._groundBaselineMaterial = function(){
    var mat = this._casterMaterial(null);
    mat.uniforms.u_casterBias.value.x = 0;
    mat.userData._alandNoCasterBias = true;      //so csmTune's live sweep skips it
    return mat;
  };

  //--- THE HERO CASCADE ------------------------------------------------------------------
  //One character's own self-shadow, in a cascade that belongs to him. See core/csm.DEFAULTS
  //.hero for the measurement that justifies it: the artifact this removes is SUB-TEXEL PHASE
  //NOISE, and the cure is that this box is centred on HIM (C.fitHero does not snap), so
  //walking no longer re-quantizes his cloth. Resolution is the secondary benefit.
  //
  //⚠ IT HOLDS ONLY HIM, AND ONLY HE READS IT. Both halves matter. If anything else rendered
  //into it, that thing would swim as he walked — the box moves with him. And the ground still
  //reads his shadow out of cascade 0, so nothing outside his own material changes.
  //
  //`heightM` is his world height; omit it and his declared _alandCasterHeight is used, then
  //1.25 m. It only sizes a quantized box, so it does not need to be exact — but it must be
  //STABLE, because a box that breathes rescales the texel and brings the fizz back.
  SunCSM.prototype.setHero = function(mesh, heightM){
    var C = ALand.core.csm;
    this.clearHero();
    if(!mesh) return false;
    var h = (heightM > 0) ? heightM
          : ((mesh.userData && mesh.userData._alandCasterHeight > 0)
              ? mesh.userData._alandCasterHeight : 1.25);
    var meshes = [];
    mesh.traverse(function(o){ if(o.isMesh || o.isSkinnedMesh) meshes.push(o); });
    if(!meshes.length) return false;
    //⚠ THE LAYER IS NOT STAMPED HERE. The hero camera draws everything carrying HERO_LAYER, but
    //only meshes that are REGISTERED CASTERS get the EVSM caster material swapped in — so a
    //mesh under him that is not a caster would render its ALBEDO into the moments buffer, which
    //is four unrelated floats read as a depth distribution. Liam has exactly that case already:
    //his real hair deliberately casts nothing (a decimated proxy casts for it), so it is under
    //his root and is not a caster. _renderHero therefore stamps the layer on precisely the set
    //it has just given caster materials to, and takes it off again afterwards.

    var cfg = this.cfg.hero || C.DEFAULTS.hero;
    var sz = cfg.mapSize;
    var rt = new THREE.WebGLRenderTarget(sz, sz, {
      format: THREE.RGBAFormat, type: this._momentType,
      minFilter: THREE.LinearMipMapLinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, stencilBuffer: false,
      generateMipmaps: true          //same immutable-storage reasoning as the cascades above
    });
    //The blur ping-pong is keyed by SIZE and shared; the hero is usually a size of its own.
    if(!this._blurs[sz]){
      this._blurs[sz] = new THREE.WebGLRenderTarget(sz, sz, {
        format: THREE.RGBAFormat, type: this._momentType,
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        depthBuffer: false, stencilBuffer: false, generateMipmaps: false
      });
    }
    var cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 1000);
    cam.matrixAutoUpdate = false;
    cam.layers.set(HERO_LAYER);
    this.hero = {mesh: mesh, meshes: meshes, heightM: h, cfg: cfg,
                 target: rt, camera: cam, matrix: new THREE.Matrix4(),
                 slabM: 0, texelM: 0, extent: 0, rendered: false, passes: 0};
    this._castersDirty = true;    //his submeshes need caster materials built for them
    return true;
  };

  SunCSM.prototype.clearHero = function(){
    var h = this.hero;
    if(!h) return false;
    //_renderHero takes the layer off every frame; this is the belt-and-braces for a hero
    //cleared mid-pass, and it is why h.meshes is kept at all after the caster set is known.
    for(var i = 0; i < h.meshes.length; i++) h.meshes[i].layers.disable(HERO_LAYER);
    if(h.target) h.target.dispose();
    this.hero = null;
    return true;
  };

  //Rendered EVERY frame a hero is registered, unlike the cascades. He animates in place, so
  //"has the camera crossed a texel" is the wrong question — a stale hero map freezes his
  //self-shadow in a pose he has left. It is one 2048² pass over one character plus two blur
  //passes, which is why the box is kept small rather than the schedule clever.
  SunCSM.prototype._renderHero = function(renderer){
    var C = ALand.core.csm;
    var h = this.hero;
    if(!h || !h.meshes.length) return false;

    h.mesh.updateWorldMatrix(true, false);
    _heroAnchor.setFromMatrixPosition(h.mesh.matrixWorld);
    //HOW FAR HIS ANCHOR MOVED SINCE THE LAST PASS. The whole feature rests on this anchor being
    //the character's own stable root: the box is centred on it, so if it is steady his cloth
    //keeps its sub-texel phase and the static goes away. Hand it an ANIMATED node instead — a
    //hips bone, anything the rig writes every frame — and the box jitters with the animation,
    //the phase moves anyway, and the cascade quietly buys nothing. That failure looks exactly
    //like "the hero cascade did not help", so measure it rather than assume it.
    if(h.lastAnchor){
      h.anchorDriftM = _heroAnchor.distanceTo(h.lastAnchor);
      h.anchorDriftMax = Math.max(h.anchorDriftMax || 0, h.anchorDriftM);
    } else h.lastAnchor = new THREE.Vector3();
    h.lastAnchor.copy(_heroAnchor);
    //⚠ AND THE BOX'S ORIENTATION MUST NOT FOLLOW THE SUN CONTINUOUSLY. The basis is built from
    //the sun direction, so a sun that moves every frame ROTATES the box every frame — and a
    //rotating box re-quantizes his cloth exactly the way a world-snapped grid does, undoing the
    //entire point of the cascade through a second door. The cascades never had this problem
    //because they only re-render once the sun has moved past sunEpsDeg; this pass renders every
    //frame, so it has to quantize the sun itself.
    //It is invisible at real time (15 deg/hour is 0.001 texels a frame) and total under an
    //accelerated day — a-land worlds routinely run one in a couple of minutes, which is over a
    //texel a frame. Hold the sun until it has genuinely moved, then step, exactly as C.fit's
    //callers do.
    if(!h.sun || C.sunMoved(h.sun, this._sunDir, this.cfg.sunEpsDeg)){
      h.sun = {x: this._sunDir.x, y: this._sunDir.y, z: this._sunDir.z};
    }
    var fit = C.fitHero(_heroAnchor, h.heightM, h.sun, h.cfg);
    var cam = h.camera;
    cam.left = -fit.halfExtent; cam.right = fit.halfExtent;
    cam.top = fit.halfExtent;   cam.bottom = -fit.halfExtent;
    cam.position.set(fit.position.x, fit.position.y, fit.position.z);
    cam.lookAt(fit.centre.x, fit.centre.y, fit.centre.z);
    cam.near = fit.near;
    cam.far = fit.far;
    cam.updateMatrix();
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    h.matrix.identity()
      .multiply(this._texSpace)
      .multiply(cam.projectionMatrix)
      .multiply(cam.matrixWorldInverse);

    //His own caster materials, swapped in for the pass — the same instances the cascades use,
    //and the two passes never overlap.
    //His own caster meshes: the intersection of "under his root" and "registered as a caster".
    //Both the material swap and the layer are applied to exactly this set, and both are undone
    //below — see the note in setHero for why the layer cannot simply be stamped once.
    var swapped = [], i, k;
    for(i = 0; i < this._casters.length; i++){
      var e = this._casters[i];
      if(h.meshes.indexOf(e.mesh) === -1) continue;
      swapped.push({mesh: e.mesh, prev: e.mesh.material});
      e.mesh.material = e.mat;
      e.mesh.layers.enable(HERO_LAYER);
    }
    if(!swapped.length) return false;   //he is not registered as a caster yet: addShadowCaster

    //THE SAME FOUR GUARDS THE CASCADE PASS TAKES, for the same four reasons — this pass calls
    //renderer.render on the live scene exactly as that one does, so every trap documented in
    //_renderCascades applies here verbatim. In particular a Color scene.background FORCE-clears
    //ignoring autoClear, and a bright sky lands on M1 >= 1: a phantom occluder at the near
    //plane, which here would put the character wholly in shadow.
    var prevTarget = renderer.getRenderTarget();
    var prevBg = this.scene.background;
    var prevFog = this.scene.fog;
    var prevAutoClear = renderer.autoClear;
    var prevAuto = renderer.shadowMap.autoUpdate;
    var prevNeeds = renderer.shadowMap.needsUpdate;
    this.scene.background = null;
    this.scene.fog = null;   //see _renderCascades: fog is part of every program's key
    renderer.autoClear = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = false;

    renderer.setRenderTarget(h.target);
    renderer.clear(false, true, false);
    //The far-plane baseline, so texels he does not cover read LIT rather than as an occluder
    //at the near plane. No ground fill and no ground mesh here: nothing but him is in this box,
    //and a fitted ground plane inside a 2 m box centred on a character is meaningless.
    var prevFillOn = this._fillMat.uniforms.u_fillOn.value;
    this._fillMat.uniforms.u_fillOn.value = 0;
    renderer.render(this._fillScene, this._blurCam);
    renderer.render(this.scene, cam);
    this._fillMat.uniforms.u_fillOn.value = prevFillOn;

    for(k = 0; k < swapped.length; k++){
      swapped[k].mesh.material = swapped[k].prev;
      swapped[k].mesh.layers.disable(HERO_LAYER);
    }

    var scratch = this._blurs[h.cfg.mapSize];
    var be = cam.matrixWorld.elements;
    _blurRight.set(be[0], be[1], be[2]);
    _blurUp.set(be[4], be[5], be[6]);
    //The HELD sun, not the live one — these strides correct for the stretch of the very basis
    //the camera above was built from, and mixing the two would correct for a frame that is not
    //the one being drawn.
    var bstr = C.blurStrides(_blurRight, _blurUp, h.sun,
                             this.cfg.blurStride, this.cfg.blurMinFrac);
    this._blurMat.uniforms.sourceTexture.value = h.target.texture;
    this._blurMat.uniforms.blurDirection.value.set(bstr.x / h.cfg.mapSize, 0);
    renderer.setRenderTarget(scratch);
    renderer.render(this._blurScene, this._blurCam);
    this._blurMat.uniforms.sourceTexture.value = scratch.texture;
    this._blurMat.uniforms.blurDirection.value.set(0, bstr.y / h.cfg.mapSize);
    renderer.setRenderTarget(h.target);
    renderer.render(this._blurScene, this._blurCam);

    h.slabM = fit.far - fit.near;
    h.texelM = fit.texel;
    h.extent = fit.extent;
    if(!h.rendered) this._heroPublish = true;   //slab/texel are only real after a pass
    h.rendered = true;
    h.passes++;

    this.scene.background = prevBg;
    this.scene.fog = prevFog;
    renderer.autoClear = prevAutoClear;
    renderer.shadowMap.autoUpdate = prevAuto;
    renderer.shadowMap.needsUpdate = prevNeeds;
    renderer.setRenderTarget(prevTarget);
    //Nothing is bound to it now — mipping a texture attached to the bound FBO is undefined.
    this._buildMips(renderer, h.target.texture);
    return true;
  };

  //--- MOVER TILES -----------------------------------------------------------------------
  //One layer per moving object, holding only that object, redrawn every frame. See
  //core/csm.DEFAULTS.movers for why they are not in the cascades and C.pickMoverClasses for who
  //gets one. Against the hero: no self-bias is needed, because a mover is in no cascade, and no
  //matrix per tile, because all tiles share one light basis — a receiver projects once and then
  //compares against a centre per tile.
  //
  //HALF FLOAT, NO MIPS. expC 5 is inside half's range (the ceiling is 5.54), and a tile's slab
  //is a few metres rather than a cascade's hundred, so the lost precision is spread over far
  //less depth. Nothing samples a wider mip: these are the sharp shadows.
  SunCSM.prototype._moverSetup = function(){
    if(this._movers) return this._movers;
    var m = this.cfg.movers, sz = m.mapSize, i;
    var type = (this.cfg.expC <= 5.5) ? THREE.HalfFloatType : THREE.FloatType;
    var rt = new THREE.WebGLArrayRenderTarget(sz, sz, m.tiles, {depthBuffer: true, stencilBuffer: false});
    //⚠ ON THE TEXTURE, AFTER CONSTRUCTION: the constructor discards texture options.
    var t = rt.texture;
    t.format = THREE.RGBAFormat;
    t.type = type;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.colorSpace = THREE.NoColorSpace;
    t.generateMipmaps = false;
    var cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 100);
    cam.matrixAutoUpdate = false;
    cam.layers.enableAll();
    var box = [], aux = [];
    for(i = 0; i < m.tiles; i++){ box.push(new THREE.Vector4(0, 0, 1, 0)); aux.push(new THREE.Vector4(1, 0, 0, 0)); }
    //A PRIVATE SCENE, so a tile does not walk the world. Objects are lent to it by writing
    //`children` directly: add() would reparent them, and a rig taken out of its group loses the
    //transform it is drawn with. Their own matrices are brought up to date by hand below.
    var scene = new THREE.Scene();
    scene.matrixWorldAutoUpdate = false;
    this._movers = {
      target: rt, camera: cam, scene: scene,
      scratch: new THREE.WebGLRenderTarget(sz, sz, {
        format: THREE.RGBAFormat, type: type, minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter, depthBuffer: false, stencilBuffer: false, generateMipmaps: false}),
      mats: new Map(),            //source material -> caster material
      state: null, held: {},      //class state, and who had a tile last frame (for fading out)
      sun: null, passes: 0, counts: null,
      //HANDED OUT BY REFERENCE and edited in place every frame, so neither the object bus nor
      //any terrain patch has to be written to as movers move.
      info: new THREE.Vector4(0, 0, 0, 0),         //tile count, uv margin
      right: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 1, 0), fwd: new THREE.Vector3(0, 0, 1),
      box: box,                                    //centre along right, up; half width; near depth
      aux: aux                                     //slab metres, strength
    };
    return this._movers;
  };

  SunCSM.prototype._dropMoverMaterials = function(){
    var M = this._movers;
    if(!M) return;
    M.mats.forEach(function(mat){ mat.dispose(); });
    M.mats.clear();
  };

  //Returns true when a receiver must be re-published (the map now exists). `live` false (sun
  //down, disabled) just switches the tiles off.
  SunCSM.prototype._renderMovers = function(renderer, camPos, live){
    var C = ALand.core.csm, cfg = this.cfg.movers, M = this._movers;
    if(!live || !this.moverProvider){ if(M) M.info.x = 0; return false; }
    var got = this.moverProvider(camPos, cfg, !!(M && M.state && M.state.wind && M.state.wind.on));
    var list = got ? got.list : [];
    if(!list.length && !M) return false;
    var fresh = !M;
    M = this._moverSetup();

    var now = ((typeof performance !== 'undefined') ? performance.now() : Date.now()) / 1000;
    M.counts = got.counts;
    var st = M.state = C.pickMoverClasses(got.counts, M.state, now, cfg);
    if(got.setWindTiled) got.setWindTiled(st.wind.on);

    //Everyone in a served class; from a class fading out, only those that already had a tile.
    var pick = [], held = {}, i, j, k;
    for(i = 0; i < C.MOVER_CLASSES.length; i++){
      var cls = C.MOVER_CLASSES[i], cs = st[cls];
      if(!(cs.weight > 0)) continue;
      for(j = 0; j < list.length && pick.length < cfg.tiles; j++){
        var mv = list[j];
        if(mv.cls !== cls || (!cs.on && !M.held[mv.key])) continue;
        held[mv.key] = 1;
        //A plant past the range is back in the cascades, so it swaps rather than dissolves.
        mv.strength = cs.weight * (cls === 'wind' ? 1 : C.moverStrength(mv.dist, cfg));
        if(mv.visible && mv.strength > 0) pick.push(mv);
      }
    }
    M.held = held;
    M.info.x = 0;
    if(!pick.length) return fresh;

    //Hold the sun, as the hero does: a basis turning every frame re-quantizes every tile.
    if(!M.sun || C.sunMoved(M.sun, this._sunDir, this.cfg.sunEpsDeg)){
      M.sun = {x: this._sunDir.x, y: this._sunDir.y, z: this._sunDir.z};
    }
    var cam = M.camera, s = M.sun;
    cam.position.set(s.x, s.y, s.z);
    //⚠ lookAt aims from matrixWorld, not from `position`, and matrixAutoUpdate is off: without
    //this it aims from wherever the last tile left the camera, and the whole basis is wrong.
    cam.updateMatrix();
    cam.updateMatrixWorld(true);
    cam.lookAt(0, 0, 0);
    cam.updateMatrix();
    var ce = cam.matrix.elements;
    M.right.set(ce[0], ce[1], ce[2]);
    M.up.set(ce[4], ce[5], ce[6]);
    M.fwd.set(-ce[8], -ce[9], -ce[10]);
    var stride = C.blurStrides(M.right, M.up, s, this.cfg.blurStride, this.cfg.blurMinFrac);

    //The same guards _renderCascades takes, for the same reasons.
    var prevTarget = renderer.getRenderTarget(), prevAutoClear = renderer.autoClear;
    var prevAuto = renderer.shadowMap.autoUpdate, prevNeeds = renderer.shadowMap.needsUpdate;
    renderer.autoClear = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = false;
    var fill = this._fillMat.uniforms.u_fillOn, prevFill = fill.value;
    fill.value = 0;
    var arr = this._blurMatArr.uniforms, prevSrc = arr.sourceArray.value;

    var n = 0;
    for(i = 0; i < pick.length; i++){
      var p = pick[i], draw = p.draw();
      if(!draw || !draw.meshes.length) continue;
      var fit = C.fitMover(p.r, cfg), back = fit.slab * 0.5 + 10;
      cam.left = cam.bottom = -fit.half;
      cam.right = cam.top = fit.half;
      cam.near = 10;
      cam.far = 10 + fit.slab;
      cam.position.set(p.x - M.fwd.x * back, p.y - M.fwd.y * back, p.z - M.fwd.z * back);
      cam.updateMatrix();
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();

      var prevMats = [];
      for(k = 0; k < draw.meshes.length; k++){
        var me = draw.meshes[k], src = draw.sources ? draw.sources[k]
          : ((me.userData && me.userData._alandShadowSourceMat) || me.material);
        prevMats.push(me.material);
        var mat = M.mats.get(src);
        if(!mat){ mat = this._casterMaterial(src); M.mats.set(src, mat); }
        mat.uniforms.u_expC.value = this.cfg.expC;
        me.material = mat;
      }
      M.scene.children = draw.roots;
      renderer.setRenderTarget(M.target, n);
      renderer.clear(false, true, false);
      renderer.render(this._fillScene, this._blurCam);
      renderer.render(M.scene, cam);
      for(k = 0; k < draw.meshes.length; k++) draw.meshes[k].material = prevMats[k];

      arr.sourceArray.value = M.target.texture;
      arr.u_layer.value = n;
      arr.blurDirection.value.set(stride.x / cfg.mapSize, 0);
      renderer.setRenderTarget(M.scratch);
      renderer.render(this._blurSceneArr, this._blurCam);
      this._blurMat.uniforms.sourceTexture.value = M.scratch.texture;
      this._blurMat.uniforms.blurDirection.value.set(0, stride.y / cfg.mapSize);
      renderer.setRenderTarget(M.target, n);
      renderer.render(this._blurScene, this._blurCam);

      M.box[n].set(p.x * M.right.x + p.y * M.right.y + p.z * M.right.z,
                   p.x * M.up.x + p.y * M.up.y + p.z * M.up.z, fit.half,
                   p.x * M.fwd.x + p.y * M.fwd.y + p.z * M.fwd.z - fit.slab * 0.5);
      M.aux[n].set(fit.slab, p.strength, 0, 0);
      n++;
      M.passes++;
    }
    M.scene.children = [];
    M.info.x = n;
    M.info.y = this.cfg.blurTexels / cfg.mapSize;
    //The receivers read the tiles out of the field atlas (shading/FieldAtlas.js).
    if(ALand.runtime.FieldAtlas) ALand.runtime.FieldAtlas.putMovers(M.target.texture, n);

    arr.sourceArray.value = prevSrc;
    fill.value = prevFill;
    renderer.autoClear = prevAutoClear;
    renderer.shadowMap.autoUpdate = prevAuto;
    renderer.shadowMap.needsUpdate = prevNeeds;
    renderer.setRenderTarget(prevTarget);
    return fresh;
  };

  SunCSM.prototype._casterMaterial = function(src){
    //ObjectLibrary.explodeMultiMaterial means nothing the instancer builds carries an array
    //material any more, but a caster can also arrive from RouteMeshBuilder or an embedder. An
    //array here used to fall straight through: `src.alphaMap` on an Array is undefined, so
    //`cutout` came out false and a multi-material tree cast a SOLID BOX into every cascade.
    if(Array.isArray(src)) src = src[0];
    //Where the alpha lives, in three's order of precedence: an alphaMap (read from its GREEN
    //channel — three's convention, and reading .a there discards the whole leaf) beats the
    //diffuse map's alpha. ObjectInstancer's _foliageCutout sets up either, depending on what
    //the imported asset shipped, so a caster that only knows about `map` casts BOXES for half
    //the trees in the library.
    var tex = null, channel = 'a';
    if(src && src.alphaMap){ tex = src.alphaMap; channel = 'g'; }
    else if(src && src.map){ tex = src.map; channel = 'a'; }
    var cutout = !!(tex && (src.alphaTest > 0 || src.transparent));

    var cb = this.cfg.casterBias;
    var uniforms = {u_expC: {value: this.cfg.expC},
                    u_casterBias: {value: new THREE.Vector3(cb.k, cb.slopeClamp, cb.constant)}};
    var vert = _conformGlsl() + '\n' + _fadeGlsl('declVert') + '\n' + CASTER_VERT;
    var frag = _fadeGlsl('declFrag') + '\n' + CASTER_FRAG;
    var defines = {};

    //SWAY WITH THE TREE. The uniforms come off ObjectMaterial's shared bus BY REFERENCE, so the
    //one bake per frame reaches the caster with no bookkeeping — the same trick the lit pass and
    //the probe volume use. The plant vector is the SOURCE MATERIAL'S OWN, also by reference, so
    //a later setWindPlant (or the inspector's Flexibility slider) reaches the object and its
    //shadow together and they cannot drift apart.
    var windSrc = _windGlsl();
    if(windSrc){
      var OMw = ALand.runtime.ObjectMaterial, wk;
      for(wk in OMw.uniforms) uniforms[wk] = OMw.uniforms[wk];
      uniforms.u_alandWindPlant  = {value: OMw.windPlantOf(src)};
      uniforms.u_alandWindPlant2 = {value: OMw.windPlant2Of(src)};
      vert = windSrc + '\n' + vert;
      defines.ALAND_WIND = '';
    }
    vert = vert.replace('ALAND_FADE_VERTEX', _fadeGlsl('vertex'));
    frag = frag.replace('ALAND_FADE_FRAGMENT', _fadeGlsl('fragment'));
    if(cutout){
      uniforms.u_alphaMap = {value: tex};
      //A transparent-but-untested material (a glass pane) has alphaTest 0; treat it as a
      //half-cut so it doesn't cast a solid slab. Real cutout foliage sets its own.
      uniforms.u_alphaCutoff = {value: src.alphaTest > 0 ? src.alphaTest : 0.5};
      defines.ALAND_CUTOUT = '';
      defines.ALAND_ALPHA_CH = channel;
      //NOTE: the asset's UV transform (map.offset/repeat, via three's alphaMapTransform) is
      //NOT applied here — an imported GLTF's cutout maps are effectively always identity. If
      //a leaf's shadow ever comes out sliced, this is the line to suspect.
      vert = CUTOUT_VERT_DECL + '\n' + vert;
      frag = CUTOUT_FRAG_DECL + '\n' + frag;
    }
    var mat = new THREE.ShaderMaterial({
      uniforms: uniforms, defines: defines,
      vertexShader: vert, fragmentShader: frag,
      //Cutout leaves are single-sided cards: a back-facing leaf still stops light.
      side: THREE.DoubleSide
    });
    //Declares the dFdx/dFdy dependency of the bias above. ⚠ THIS IS A NO-OP ON THE THREE WE
    //SHIP — A-Frame 1.7's build emits no `GL_OES_standard_derivatives` pragma at all (it dropped
    //WebGL1), so the flag is documentation, not plumbing. Derivatives in a GLSL ES 1.00
    //ShaderMaterial are nonetheless fine here, and the proof is already in the scene: three's
    //own alpha-to-coverage chunk calls fwidth() in exactly this shader class, which is what
    //a-land's foliage `alphaEdge` path has been running on since it was browser-verified.
    mat.extensions = mat.extensions || {};
    mat.extensions.derivatives = true;
    return mat;
  };

  //Generate the mip chain for a moment texture, through the GL object three already owns.
  //Float textures can only be mipped where they can be filtered, which is the same
  //OES_texture_float_linear the blur already depends on — without it the shadows are
  //hard-edged anyway and the softening quietly stays at level 0.
  //`isArray` picks the binding point: the three cascades share one TEXTURE_2D_ARRAY (and one
  //generateMipmap on it rebuilds all three layers), while the hero cascade is still its own
  //TEXTURE_2D.
  SunCSM.prototype._buildMips = function(renderer, texture, isArray){
    if(!this._floatLinear) return;
    var props = renderer.properties.get(texture);
    var handle = props && props.__webglTexture;
    if(!handle) return;
    var gl = renderer.getContext();
    var target = isArray ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
    var state = renderer.state;
    if(state && state.bindTexture) state.bindTexture(target, handle);
    else gl.bindTexture(target, handle);
    gl.generateMipmap(target);
  };

  //How far this cascade's slab must reach above the terrain: the tallest caster that
  //actually stands in its footprint. A cascade covering 48 m of meadow gets a slab sized
  //for the grass in it, not for the tree a kilometre away that only the far cascade will
  //ever draw. Unbounded casters (a scattered field whose extent could not be measured)
  //count everywhere, so this can never under-reach a caster it is going to rasterize.
  //How much of the depth slab the fitted ground plane must keep clear of the NEAR end before
  //the fill is worth having. Not zero: FILL_FRAG's own z <= 0 bail catches only the fragments
  //that are already past it, and a baseline at z = 0.01 shadows everything behind it just as
  //effectively as one at z = 0. Two percent of the slab.
  var FILL_NEAR_MARGIN = 0.02;

  //--- THE GROUND BASELINE, AS GEOMETRY -----------------------------------------------------
  //⚠ WHY THIS REPLACES A FITTED PLANE, after six rounds of the plane's bugs.
  //
  //The shadow map's empty parts need a baseline the blur can average against — paint them at
  //the far plane and exp(c*1) swamps any real occluder, so the edge is a cliff with no penumbra
  //(measured: a footprint 50% blocked reads 1.000 lit). The baseline has to be the GROUND.
  //
  //A least-squares PLANE was the first answer and every one of its failures was the same shape:
  //its tilt and intercept had to be settled together but were settled apart; its intercept was
  //an extrapolation to world (0,0) kilometres away; and — the one that actually shipped — it
  //was fitted over a 20 m grid and PAINTED across the cascade's ground footprint, which at a
  //14 degree sun is 64 m, because `extent` is measured perpendicular to the light and the
  //ground under it stretches by 1/sin(altitude). Extrapolated 3.2x, a 0.088 tilt is 1.95 m of
  //error against a 0.19 m spread, so the baseline sat ABOVE the terrain and the whole footprint
  //read occluded. No amount of fitting fixes that: one plane cannot describe 64 m of hills.
  //
  //So: no plane. A grid of the ACTUAL ground, rendered as a caster.
  //
  //⚠ AND NOT THE TERRAIN'S OWN PATCHES, which is the obvious move and does not work: their
  //geometry is a flat grid displaced in terrain.vert from the height texture, so a generic
  //caster material rasterizes the UNDISPLACED grid — a flat plane at the patch's base height.
  //Teaching terrain.vert an EVSM path means regenerating a shader; this mesh is ours and needs
  //no such thing.
  //
  //⚠ THE GRID IS BUILT IN WORLD SPACE, ALIGNED TO THE FOOTPRINT, and that is what dodges the
  //hard part. Indexing anything by the map's (u,v) needs the inverse — and `C.basis` makes
  //`right.y == 0` but leaves `up` mostly VERTICAL at a low sun, so v depends on the height at
  //the point you are trying to find the height of. Building geometry instead lets the vertex
  //shader do that projection forwards, for free.
  //Metres of bias per metre of grid spacing — see _groundMesh. Fitted to two measured points on
  //this island's terrain; re-measure on ground with a different character (a rockier world needs
  //more, a flatter one less), by lowering the bias until the ground starts shadowing itself on
  //bumps and taking the value just above it.
  var GROUND_BIAS_PER_M = 0.30;
  //⚠⚠ ...AND A FLOOR, BECAUSE THE MISMATCH IS NOT ALL SAMPLING. Measured on the island:
  //   spacing 1.00 m -> needs 0.30      spacing 0.50 m -> needs 0.15
  //   spacing 0.25 m -> STILL needs 0.15, not 0.075
  //so 0.5 m is a KNEE, not a waypoint. Below it the grid is no longer the thing that disagrees
  //with the terrain being drawn — what is left is the CDLOD morph and detail finer than the
  //grid, neither of which more vertices can reach. A finer grid past this point costs
  //vertices, buys nothing, and (before this floor existed) derived a bias too small to clear
  //the residual, which put the ground back to shadowing itself.
  var GROUND_BIAS_FLOOR_M = 0.15;

  //The world rectangle a cascade's box covers on level ground: `extent` across the sun, and
  //`extent / sin(altitude)` along it.
  //Rebuild the baseline mesh for this cascade. Returns the mesh, or null when there is no
  //usable ground under it.
  SunCSM.prototype._groundMesh = function(c, fit){
    if(!this.heightAt){ c.groundStats = null; return null; }
    //⚠ NEAR CASCADES ONLY, BY EXTENT. Cascade 2 is 1024 m across, which at a low sun is 4 km of
    //ground; a grid dense enough to be a baseline there is not a grid, it is the terrain. The
    //far cascades keep the far-plane constant, which is what they had before any of this.
    var cap = (this.cfg.groundMeshMaxExtent == null)
      ? C_GROUND_MAX_EXTENT : this.cfg.groundMeshMaxExtent;
    //⚠ CLEARED ON EVERY DECLINE. Left behind, last render's stats keep being reported after the
    //mesh has stopped drawing, so an A/B reads as "no change" when it in fact changed twice.
    if(c.cfg.extent > cap){ c.groundStats = null; return null; }

    var C = ALand.core.csm;
    var fp = C.groundFootprint(c.cfg.extent, fit.basis, this._sunDir.y);
    //Spacing is chosen to hit ~1 m and then relaxed until the grid fits the vertex budget, so
    //this cannot quietly become a per-frame megabyte on a shallow sun.
    var want = (this.cfg.groundMeshSpacingM == null) ? 1.0 : this.cfg.groundMeshSpacingM;
    var maxV = (this.cfg.groundMeshMaxVerts == null) ? 4096 : this.cfg.groundMeshMaxVerts;
    var spacing = want;
    var nr, na;
    for(var guard = 0; guard < 24; guard++){
      //+2 rows/columns of margin: the lattice snap below moves the centre by up to half a
      //spacing, and the grid may not uncover the cascade's own edge when it does.
      nr = Math.max(2, Math.round(2 * fp.halfR / spacing) + 3);
      na = Math.max(2, Math.round(2 * fp.halfA / spacing) + 3);
      if(nr * na <= maxV) break;
      spacing *= 1.5;
    }

    var g = c.ground || (c.ground = {});
    var count = nr * na;
    if(!g.pos || g.pos.length !== count * 3){
      g.pos = new Float32Array(count * 3);
      //⚠ A SEPARATE MISS MARKER, not a sentinel written into the positions. A NaN in a vertex
      //buffer is not a value the GPU tolerates, and writing 0 instead makes the miss finite and
      //indistinguishable from real ground at sea level — which is the same trap getHeightAt's
      //default already set once.
      g.ok = new Uint8Array(count);
      g.idx = new Uint32Array((nr - 1) * (na - 1) * 6);
      g.geo = null;
    }

    //⚠⚠ SNAP THE GRID TO ITS OWN LATTICE, and this is not only a saving. A grid that slides
    //continuously under the camera makes the BASELINE slide with it, so every fragment's
    //baseline depth changes a little every frame and the whole shadow shimmers — the same
    //lesson the relief grid learned in round 10b. Snapped, the sample SET is constant while the
    //camera crosses a cell, and the mesh is rebuilt only when it actually changes: the cascade
    //re-renders whenever the camera moves 0.39 cm (its texel), which is most frames, and
    //rebuilding 16k heights that often would be a real cost for no change in the answer.
    //`right` and `along` are orthonormal in the xz plane, so this round-trip is exact.
    var pr = fit.centre.x * fp.rx + fit.centre.z * fp.rz;
    var pa = fit.centre.x * fp.ax + fit.centre.z * fp.az;
    var kr = Math.round(pr / spacing), ka = Math.round(pa / spacing);
    var cx = fp.rx * (kr * spacing) + fp.ax * (ka * spacing);
    var cz = fp.rz * (kr * spacing) + fp.az * (ka * spacing);

    //Nothing moved that the grid can see: reuse it whole rather than re-sampling the terrain.
    //The sun is in the key because the footprint's axes turn with it.
    var key = kr + '|' + ka + '|' + spacing.toFixed(3) + '|' + nr + 'x' + na + '|' +
              this._sunDir.x.toFixed(3) + ',' + this._sunDir.y.toFixed(3) + ',' +
              this._sunDir.z.toFixed(3);
    if(g.key === key && g.mesh) return g.mesh;
    //Behind the ground along the light, so the ground is never shadowed by its own baseline.
    //⚠ ALONG THE LIGHT, NOT DOWNWARD. A vertical drop of d is d/sin(altitude) of depth, so the
    //same number means four times as much at dusk as at noon and the peter-panning it costs
    //swings with the sun. One step along `fwd` is one metre of depth at every sun angle.
    //⚠⚠ THE BIAS IS A CONSEQUENCE OF THE SPACING, NOT AN INDEPENDENT KNOB. It exists to clear
    //the gap between this grid and the terrain actually drawn, and that gap is the grid's own
    //sampling error — measured on the island, it scales LINEARLY with the spacing:
    //   spacing 1.0 m needed bias 0.30      spacing 0.5 m needed bias 0.15
    //(Linear, not quadratic, because below about a metre the terrain is itself a bilinear
    //interpolation of ~1 texel/m data, so there is no curvature left to square.)
    //Tying them means a denser grid automatically buys back the shadow the bias costs, instead
    //of leaving two knobs that have to be moved together and silently disagree when they are
    //not. An explicit `groundBiasM` still overrides, for measuring.
    var bias = (this.cfg.groundBiasM == null)
      ? Math.max(GROUND_BIAS_FLOOR_M, GROUND_BIAS_PER_M * spacing)
      : this.cfg.groundBiasM;
    var bx = this._sunDir.x * -bias, by = this._sunDir.y * -bias, bz = this._sunDir.z * -bias;

    var finite = 0, p = g.pos, ok8 = g.ok, k = 0, vi = 0;
    for(var ia = 0; ia < na; ia++){
      var ta = (na === 1) ? 0 : (ia / (na - 1) * 2 - 1) * fp.halfA;
      for(var ir = 0; ir < nr; ir++){
        var tr = (nr === 1) ? 0 : (ir / (nr - 1) * 2 - 1) * fp.halfR;
        var wx = cx + fp.rx * tr + fp.ax * ta;
        var wz = cz + fp.rz * tr + fp.az * ta;
        //⚠ NaN ON A MISS, not the default 0 — an unstreamed tile answering "sea level" would
        //build a baseline thirty metres under the world and shadow nothing, or over it and
        //shadow everything. The quads around a miss are dropped below instead.
        var h = this.heightAt(wx, wz);
        var ok = isFinite(h);
        if(ok) finite++;
        ok8[vi++] = ok ? 1 : 0;
        //A missed vertex still needs A position (the buffer is uploaded whole); it is simply
        //never referenced, because every quad touching it is dropped below.
        p[k] = wx + bx; p[k + 1] = (ok ? h : 0) + by; p[k + 2] = wz + bz;
        k += 3;
      }
    }
    //Nothing to stand on: leave the far-plane baseline rather than invent a surface.
    if(finite < count * 0.25){ c.groundStats = null; return null; }

    //Indices, skipping any quad with a corner we could not sample. A hole reads as "nothing
    //is here" — the fill may miss a shadow; it may never invent one.
    var idx = g.idx, ni = 0;
    for(var ja = 0; ja < na - 1; ja++){
      for(var jr = 0; jr < nr - 1; jr++){
        var i00 = ja * nr + jr, i10 = i00 + 1, i01 = i00 + nr, i11 = i01 + 1;
        if(!ok8[i00] || !ok8[i10] || !ok8[i01] || !ok8[i11]) continue;
        idx[ni++] = i00; idx[ni++] = i01; idx[ni++] = i10;
        idx[ni++] = i10; idx[ni++] = i01; idx[ni++] = i11;
      }
    }
    if(!ni){ c.groundStats = null; return null; }

    if(!g.geo){
      g.geo = new THREE.BufferGeometry();
      g.geo.setAttribute('position', new THREE.BufferAttribute(g.pos, 3));
      g.geo.setIndex(new THREE.BufferAttribute(g.idx, 1));
      g.mesh = new THREE.Mesh(g.geo, this._groundMat ||
        (this._groundMat = this._groundBaselineMaterial()));
      //⚠⚠ THE CASCADE CAMERA IS `layers.set(CASTER_LAYER)` — IT SEES LAYER 7 AND NOTHING ELSE.
      //A mesh left on the default layer 0 is silently culled: the geometry builds, the stats
      //report 2080 triangles, `renderer.render` is called, and the map comes back empty white.
      //There is no error anywhere in that chain. (2026-08-28: `csmPeek` showed a blank cascade
      //with only the character's silhouette in it, which is what finally said so.)
      g.mesh.layers.set(CASTER_LAYER);
      g.mesh.frustumCulled = false;
      g.mesh.matrixAutoUpdate = false;      //positions are already world space
    }
    g.geo.attributes.position.needsUpdate = true;
    g.geo.index.needsUpdate = true;
    g.geo.setDrawRange(0, ni);
    //What it actually built, for csmTune — "is the mesh on" is the first question anyone asks
    //and the answer is not visible in the picture.
    //⚠⚠ WHAT THE BIAS COSTS, because it is otherwise invisible and it is not small. The
    //baseline sits `bias` behind the ground along the light, so a caster's shadow cannot read
    //dark until it is further in front of the receiver than that — and the loss is measured in
    //METRES OF SHADOW LENGTH, not in the centimetres the knob is typed in. Measured against
    //the bound at 14.4 deg: 0.03 m of bias costs 0.30 m of shadow, 0.10 costs 1.00,
    //0.30 costs 2.78 — against a 1.25 m character whose whole shadow is 4.9 m long.
    //⚠ The 9.5 is fitted to that curve and SATURATES at large bias; it is a diagnostic, not a
    //model. If this number is a large fraction of your caster's shadow, the bias is not the
    //thing to raise — the mesh is disagreeing with the terrain that is actually drawn, and
    //that disagreement is what to shrink.
    var cosA = Math.sqrt(Math.max(0, 1 - this._sunDir.y * this._sunDir.y));
    c.groundStats = {verts: count, spacingM: +spacing.toFixed(2),
                     grid: nr + 'x' + na, tris: ni / 3,
                     footprintM: +(2 * fp.halfR).toFixed(1) + 'x' + (2 * fp.halfA).toFixed(1),
                     droppedPct: +((1 - finite / count) * 100).toFixed(1),
                     biasM: +bias.toFixed(3),
                     biasAuto: this.cfg.groundBiasM == null,
                     //True when the grid is finer than the mismatch it is trying to clear —
                     //i.e. those vertices are being spent for nothing.
                     biasFloored: this.cfg.groundBiasM == null &&
                                  GROUND_BIAS_PER_M * spacing < GROUND_BIAS_FLOOR_M,
                     shadowLostM: +(9.5 * bias * cosA).toFixed(2)};
    g.key = key;
    return g.mesh;
  };

  //--- THE TERRAIN, AS ITS OWN CASTER AND ITS OWN BASELINE --------------------------------
  //⚠⚠ THIS IS THE THING THE PLANE AND THE GRID WERE BOTH APPROXIMATING. See core/csm.DEFAULTS
  //.terrainCaster for the argument; the short version is that the only description of the drawn
  //terrain that cannot disagree with the drawn terrain is the drawn terrain, and a patch is one
  //material swap away from being a caster.
  //
  //⚠ THE SWAP IS THE WHOLE MECHANISM, and it works only because the twin SHARES the patch's
  //uniforms object (TerrainMaterial). Same u_cameraPos, so the same CDLOD morph; same tile and
  //parent heightmaps, so the same displacement; same everything. There is no bias to tune here
  //because there is no sampling error to clear — contrast _groundMesh's 0.15 m floor, which was
  //paying for the difference between getHeightAt and what terrain.vert actually draws.
  //
  //⚠ AND IT MAKES THE TERRAIN SHADOW ITSELF, which is a behaviour change and not a baseline
  //detail: a ridge occludes the valley floor for real, inside every cascade that draws it. The
  //horizon atlas still multiplies on top (terrain.frag) and still owns everything past the last
  //cascade that draws terrain — 4 m per cell is coarse near the camera and exactly right at a
  //kilometre.
  //
  //Layers only, no second scene: the cascade camera is layers.set(CASTER_LAYER) and the patches
  //are already in the scene it renders, so enabling that layer for the pass folds them into the
  //SAME renderer.render call that draws the object casters.
  SunCSM.prototype._beginTerrainCasters = function(c, fit){
    //core/csm, per the rule the suite enforces: every prototype method that touches C declares
    //it, so no method depends on another having run first.
    var C = ALand.core.csm;
    c.terrainStats = null;
    if(!this._terrainCasterCovers(c)) return 0;
    var patches = this.patchProvider() || [];
    if(!patches.length) return 0;

    var fp = C.groundFootprint(c.cfg.extent, fit.basis, this._sunDir.y);
    //ONE write for the whole world: the twins share these two uniform entries by reference.
    //⚠ expC has to be the SAME number the receivers and the prefill quad use, or the moments in
    //this map are in a different warp from the one the shader inverts. Pushed every pass rather
    //than at build time so a csmTune sweep reaches the terrain along with everything else.
    var TM = ALand.runtime && ALand.runtime.TerrainMaterial;
    var kT = (this.cfg.terrainCasterBias == null)
      ? this.cfg.casterBias.k : this.cfg.terrainCasterBias;
    if(TM && TM.setCasterParams){
      TM.setCasterParams(this.cfg.expC, {k: kT,
                                         slopeClamp: this.cfg.casterBias.slopeClamp,
                                         constant: this.cfg.casterBias.constant});
    }

    var swapped = this._terrainSwapped || (this._terrainSwapped = []);
    swapped.length = 0;
    for(var i = 0; i < patches.length; i++){
      var p = patches[i];
      if(!p || !p.mesh || !p.mesh.visible || !p.material) continue;
      var u = p.material.uniforms;
      var twin = p.material.userData && p.material.userData.alandCasterMaterial;
      //A patch with no twin is not an error: a trimmed build, or a material this director did
      //not construct. It simply does not cast, exactly as before this existed.
      if(!twin || !u || !u.u_patchOrigin || !u.u_patchSize) continue;
      //⚠ THE NODE RECT, NOT THE TILE RECT. A sub-tile node renders a fraction of its tile's
      //world area; culling by the tile would keep patches whose geometry is nowhere near.
      var ox = u.u_patchOrigin.value.x, oz = u.u_patchOrigin.value.y;
      var sz = u.u_patchSize.value;
      if(!(sz > 0)) continue;
      if(!C.footprintHitsRect(fp, fit.centre.x, fit.centre.z, ox, oz, ox + sz, oz + sz)) continue;
      swapped.push(p.mesh, p.mesh.material, u, u.u_skirtDepth ? u.u_skirtDepth.value : 0);
      p.mesh.material = twin;
      p.mesh.layers.enable(CASTER_LAYER);
      //⚠⚠ THE SKIRT MUST NOT CAST, and it is the one part of the drawn patch that is NOT the
      //drawn surface. terrain.vert hangs a vertical wall u_skirtDepth (1.5 m) straight down off
      //every patch edge to plug hairline cracks between neighbouring lods, and pins its SHADING
      //to the edge above it so the wall is invisible in the lit image. To a light camera it is
      //not invisible at all: a vertical wall projects to a strip 1.5*cos(altitude) wide in the
      //map, its depth runs BEHIND the edge it hangs from, and wherever the ground falls away
      //down-sun faster than the light descends it wins the depth test against real terrain and
      //shadows a band 1.5/(tan(slope) - tan(altitude)) metres wide — metres, at a low sun —
      //along every patch boundary. Boundaries are rings around the camera, so that reads as
      //dark bands at mid distance, and they are worst exactly where the patches are biggest:
      //a high camera.
      //
      //Zero is not an approximation of "no skirt": the ring duplicates the perimeter vertices
      //exactly (CDLODPatch's geometry), so with no drop it collapses onto them and the wall
      //triangles are degenerate — no crack, no wall, nothing rasterized. And a crack would be
      //harmless here anyway: a sub-texel gap in the caster is closed by the blur, while the
      //wall is a metres-wide phantom occluder.
      if(u.u_skirtDepth && !this.cfg.terrainCasterSkirts) u.u_skirtDepth.value = 0;
    }
    var drawn = swapped.length / 4;
    if(!drawn) return 0;
    //WHAT THIS PASS ACTUALLY RASTERIZED, not what cfg says it would — the same rule
    //`asRendered` follows, and the reason six knobs once survived inert for a week.
    //WHAT THE BIAS COSTS, IN METRES, because it is the one number that says whether it is too
    //big — and it cannot be read off `casterK`, which is a texel count in a slab whose depth
    //changes with the sun. A caster pushed down-sun by k*slope fails to shadow anything within
    //that distance of its own surface, so a ridge's shadow STARTS LATE by:
    //  lostM  — on level ground, k * extent * cot(altitude) / mapSize. The everyday number.
    //  capM   — at the slope clamp, i.e. a face nearly parallel to the light. The ceiling, and
    //           the clamp is a silhouette guard rather than a terrain slope, so real ground
    //           should sit nowhere near it. If it does, the clamp is the knob, not k.
    var sinA = Math.max(this._sunDir.y, 0.02);
    var lift = Math.sqrt(Math.max(0, 1 - sinA * sinA)) / sinA;
    var slabM = (fit.far > fit.near) ? fit.far - fit.near : 0;
    c.terrainStats = {patches: drawn,
                      footprintM: +(2 * fp.halfR).toFixed(1) + 'x' + (2 * fp.halfA).toFixed(1),
                      casterK: kT, expC: this.cfg.expC,
                      skirts: !!this.cfg.terrainCasterSkirts,
                      biasFrom: this.cfg.terrainCasterBias == null ? 'casterBias.k (object bias)'
                                                                  : 'terrainCasterBias',
                      lostM: +(kT * c.cfg.extent * lift / c.cfg.mapSize).toFixed(3),
                      capM: +(kT * this.cfg.casterBias.slopeClamp * slabM).toFixed(2)};
    return drawn;
  };

  //Undo it: every mesh back to its lit material, off the caster layer. Called unconditionally
  //at the end of the pass, in the same place the object casters are restored — a patch left on
  //layer 7 with a moments shader on it would render the SCENE as EVSM garbage.
  SunCSM.prototype._endTerrainCasters = function(){
    var sw = this._terrainSwapped;
    if(!sw || !sw.length) return;
    for(var i = 0; i < sw.length; i += 4){
      sw[i].material = sw[i + 1];
      sw[i].layers.disable(CASTER_LAYER);
      //And the skirt, or the patch draws with no crack plug for the rest of the frame.
      if(sw[i + 2].u_skirtDepth) sw[i + 2].u_skirtDepth.value = sw[i + 3];
    }
    sw.length = 0;
  };

  //True when the terrain will draw itself into this cascade, so the two OLDER baselines — the
  //fitted plane and the sampled ground mesh — must stand down. All three are alternatives, and
  //painting more than one puts a wronger baseline over the right one.
  SunCSM.prototype._terrainCasterCovers = function(c){
    var C = ALand.core.csm;
    if(this.cfg.terrainCaster === false || !this.patchProvider) return false;
    var cap = (this.cfg.terrainCasterMaxExtent == null)
      ? C.DEFAULTS.terrainCasterMaxExtent : this.cfg.terrainCasterMaxExtent;
    return c.cfg.extent <= cap;
  };

  //How many of an InstancedMesh's slots belong in the cascades. The instancer packs movers LAST
  //and records where they start; a mesh it did not build draws everything.
  function _castCount(m){
    var n = m.userData && m.userData._alandCastCount;
    return (n == null) ? m.count : Math.min(n, m.count);
  }

  var C_GROUND_MAX_EXTENT = 32;   //cascade 0 (16 m) yes; 96 m and 1024 m keep the far plane

  SunCSM.prototype._padFor = function(extent){
    //⚠ THE TEST BOX IS DELIBERATELY WIDER THAN THE CASCADE (2026-08-26). A hard overlap test
    //makes an object standing on the footprint boundary toggle the pad — and therefore the whole
    //depth slab, and therefore every normalized depth the penumbra is computed from — ON AND OFF
    //as the camera jitters across the line. That is Dante's "changes shape a lot if it's near
    //another object", and it was harmless only while the shadow edge had no soft band to
    //perturb. Half an extent of slack means the pad is already paid before the object matters,
    //and it costs a slab that is occasionally deeper than the minimum, which settleCover then
    //relaxes back down smoothly instead of stepping.
    var half = extent * 0.75;
    var minX = this._tmpPivot.x - half, maxX = this._tmpPivot.x + half;
    var minZ = this._tmpPivot.z - half, maxZ = this._tmpPivot.z + half;
    var pad = 0;
    for(var i = 0; i < this._casters.length; i++){
      var c = this._casters[i];
      if(!(c.height > 0)) continue;
      //⚠⚠ A CASTER THAT DRAWS NOTHING CASTS NOTHING. `_alandCasterHeight` is stamped per ASSET
      //and never cleared, while an InstancedMesh's `count` is set per FRAME by the LOD binning —
      //so an unused LOD level of a tall asset sits in the caster list advertising 29 m of height
      //with count 0 and an EMPTY bounding box. Empty bounds mean "extent unknown", which the
      //test below treats as "could be anywhere" and therefore counts EVERYWHERE.
      //
      //Measured on the island (Dante, 2026-08-28): one such mesh, `height 28.98, spans null,
      //instances 0`, was setting `pad` to 30.98 on ALL THREE cascades — a 129 m depth slab
      //around a 1.25 m boy standing in open grass, which is the EVSM precision that blocky
      //contact shadows get blamed on. It had been unexplained since round 10.
      //
      //`count` is read HERE, per frame, and not at rebuild time on purpose: a level that is
      //empty now may be populated three frames later when the camera moves, and the rebuild
      //does not run for that.
      var m = c.mesh;
      if(m.visible === false) continue;
      if(m.isInstancedMesh && !(_castCount(m) > 0)) continue;
      var b = c.bounds;
      if(b && (b.maxX < minX || b.minX > maxX || b.maxZ < minZ || b.minZ > maxZ)) continue;
      if(c.height > pad) pad = c.height;
    }
    return pad > 0 ? pad + 2.0 : this._casterPad;
  };

  //Per-frame. Returns TRUE when the published uniforms changed, so the caller knows to push
  //them to the terrain patches (objects share the uniform bus by reference and need nothing).
  //
  //`sunDir` points TOWARD the sun (three's directionalLights[i].direction convention).
  //`pivotY` is the ground height under the camera — anchoring the cascade to the GROUND
  //rather than to the camera's altitude is what keeps a flying camera's cascades from
  //sliding off the terrain they are supposed to be shadowing.
  SunCSM.prototype.render = function(renderer, camera, sunDir, pivotY){
    var C = ALand.core.csm;
    var wasOn = this._on;

    //EVSM is built on FILTERED float textures — bilinear + a Gaussian blur of the moments is
    //what turns four numbers into a variance. WebGL2 can sample float targets but only
    //filters them with OES_texture_float_linear; without it every fetch is nearest, the
    //variance collapses, and the Chebyshev bound degenerates into the hard depth compare we
    //came here to avoid (with no error, just ugly shadows). Check once, loudly.
    if(renderer && this._floatLinear == null){
      this._floatLinear = !!(renderer.extensions && renderer.extensions.get('OES_texture_float_linear'));
      if(!this._floatLinear){
        console.warn('[TerrainSunCSM] OES_texture_float_linear is missing — the EVSM moments ' +
                     'cannot be filtered, so sun shadows on objects will look hard-edged and noisy.');
      }
    }

    //Sun below the horizon (or grazing it): nothing to cast. The terrain's horizon map already
    //says "shadowed everywhere" at that altitude, and a cascade fitted to a sun on the horizon
    //has a depth slab the length of the world.
    var live = this.enabled && !!renderer && !!camera && !!this.scene && sunDir && sunDir.y > 0.02;
    if(live && this._castersDirty) this._rebuildCasters();
    //Movers do not need a cascade caster to exist, so this comes before the test below. From the
    //director's tick only: they were posed earlier in it, and a refresh call is someone else's.
    var moverPub = false;
    if(!this._refreshPending){
      if(live) this._sunDir.set(sunDir.x, sunDir.y, sunDir.z).normalize();
      if(camera) camera.getWorldPosition(this._tmpCam);
      moverPub = this._renderMovers(renderer, this._tmpCam, live);
    }
    if(live && !this._casters.length) live = false;   //nothing to cast: the map is a no-op

    if(!live){
      this._on = false;
      return wasOn || moverPub;   //changed only if we were on a moment ago
    }

    this._sunDir.set(sunDir.x, sunDir.y, sunDir.z).normalize();
    camera.getWorldPosition(this._tmpCam);
    this._tmpPivot.set(this._tmpCam.x, (pivotY == null) ? this._tmpCam.y : pivotY, this._tmpCam.z);

    //Which cascades are stale, and WHY — the two reasons get different scheduling (core/csm
    //.schedule says why). Sun-stale cascades must move together or the receiver's cross-fade
    //band tears; key-stale ones (the camera crossed that cascade's snapped texel) differ by
    //less than a texel and amortize round-robin.
    //THE LATTICE ORIGIN (C.fit's opts.origin). Re-anchored at the camera when the sun has
    //turned past sunEpsDeg since the last anchoring -- the same test that re-renders every
    //cascade together, so moving the lattice then costs nothing -- or when the camera has
    //wandered LATTICE_REANCHOR_M from it, which makes every key stale in the ordinary
    //round-robin way, once.
    var LATTICE_REANCHOR_M = 256;
    var lo = this._latticeOrigin;
    if(!lo || C.sunMoved(this._latticeSun, this._sunDir, this.cfg.sunEpsDeg) ||
       Math.abs(this._tmpPivot.x - lo.x) > LATTICE_REANCHOR_M ||
       Math.abs(this._tmpPivot.z - lo.z) > LATTICE_REANCHOR_M){
      this._latticeOrigin = lo = {x: this._tmpPivot.x, y: this._tmpPivot.y, z: this._tmpPivot.z};
      this._latticeSun = {x: this._sunDir.x, y: this._sunDir.y, z: this._sunDir.z};
    }

    this._windRefresh();

    if(this._tickFrame == null) this._tickFrame = 0;
    var fits = [], stale = [], sunStale = false, i;
    for(i = 0; i < this.cascades.length; i++){
      var c = this.cascades[i];
      //Per-cascade slab depth (③e): LOCAL relief for this cascade's footprint (not the whole
      //world's) plus the tallest caster that exists (not a 64 m worst case). Both are the
      //honest minimum, so the near cascade gets a shallow high-precision slab without ever
      //clipping a real caster.
      //THE PROVIDER MAY ANSWER WITH A NUMBER OR WITH {relief, floor}. The number is the original
      //contract and stays exactly as it was; the object form additionally names the y of the
      //LOWEST ground in this cascade's footprint, which is what turns the ground-plane prefill
      //on (see FILL_FRAG / core/csm.groundFillZ). Anything that does not supply a floor — the
      //editor before its provider exists, a dist build, a headless test, a sibling driving the
      //CSM itself — keeps the far-plane baseline and today's behaviour byte for byte.
      var rp = this.reliefProvider
        ? this.reliefProvider(this._tmpPivot.x, this._tmpPivot.z, c.cfg.extent)
        : this.relief;
      var obj = rp && typeof rp === 'object';
      var relief = obj ? rp.relief : rp;
      //`plane` is a least-squares fit of the ground under this cascade ({y0, dydx, dydz}); the
      //older `floor` (a plain y) is still accepted and means a horizontal one.
      var plane = obj ? (rp.plane || (rp.floor != null ? {y0: rp.floor, dydx: 0, dydz: 0} : null))
                      : null;
      var spread = (obj && rp.spread > 0) ? rp.spread : 0;

      //SETTLE THE INPUTS BEFORE THEY REACH fit() — core/csm's settleCover/settleTrack say why,
      //and it is the difference between a soft edge and a spasming one. Relief and pad may never
      //under-cover (a clipped caster stops casting), so they grow at once and relax gradually;
      //the floor only has to be roughly right, because the leftover lag is handed straight to
      //the baseline's spread below, where it is exactly the error that spread exists to absorb.
      var st = c.settled || (c.settled = {});
      st.relief = C.settleCover(st.relief, relief);
      st.pad = C.settleCover(st.pad, this._padFor(c.cfg.extent));
      var fit = C.fit(c.cfg, this._sunDir, this._tmpPivot,
                      {relief: st.relief, slabPad: st.pad, groundPlane: null, origin: lo});
      if(plane){
        //⚠⚠⚠ SETTLE THE PLANE'S HEIGHT UNDER THE CASCADE, NOT ITS INTERCEPT AT WORLD (0,0).
        //This is the whole bug behind Dante's square, and it is a CONDITIONING error, not a
        //logic one. `plane.y0` is the intercept where x = z = 0, which on this island is 2.9 km
        //from the cascade — so it is a wild extrapolation (measured: y0 = 243.32 for a plane
        //that is at -4.5 m under the character) and it is only meaningful TOGETHER with the
        //tilt that produced it. Settling the two INDEPENDENTLY decouples them, and the lever arm
        //on that disagreement is the WORLD COORDINATE:
        //
        //  a tilt lag of 0.0005 costs 2.05 m of height at x = z = 2048
        //  ...while `tiltLag` below compensates (0.0005+0.0005) * half = 0.008 m
        //
        //Off by 250x. Measured on the island: the plane sat 0.71 m ABOVE the ground with 0.19 m
        //of spread to cover it, so every receiver in the 16 m footprint read occluded — a 64 m
        //patch of hillside (1/sin(14.4 deg) = 4x stretch) that faded in and out as the settling
        //wandered, and vanished with `groundFill: 0`.
        //
        //Settled at the CENTRE the quantity is a height near the ground, the tilt's lever arm
        //really is `half`, and `tiltLag` means what it says.
        var cx = this._tmpPivot.x, cz = this._tmpPivot.z;
        var yAtCentre = plane.y0 + (plane.dydx || 0) * cx + (plane.dydz || 0) * cz;
        //⚠ DOWN AT ONCE, UP GRADUALLY — see C.settleUnder. A plane above the ground is a
        //cascade-wide blackout, not a soft error, so the settling may never leave it there.
        st.yc = C.settleUnder(st.yc, yAtCentre);
        //The tilt settles symmetrically (a gradient has no safe side), on a much tighter snap
        //threshold: a "teleport" in it is a fraction, not a distance.
        st.dydx = C.settleTrack(st.dydx, plane.dydx || 0, 0.15, 0.5);
        st.dydz = C.settleTrack(st.dydz, plane.dydz || 0, 0.15, 0.5);
        //⚠ AND THE TILT'S LAG IS PAID FOR BY LOWERING THE PLANE, NOT BY WIDENING THE SPREAD.
        //A tilt error is signed: it lifts one side of the footprint by however much it drops the
        //other, so SOME of the cascade is always above the lagging plane. A wider spread softens
        //that but still darkens it. Dropping the height by the worst-corner error instead makes
        //the settled plane provably at or below the target everywhere it is sampled — which is
        //the property that makes a blackout impossible rather than merely unlikely.
        var half = c.cfg.extent * 0.5;
        var tiltLag = (Math.abs(st.dydx - (plane.dydx || 0)) +
                       Math.abs(st.dydz - (plane.dydz || 0))) * half;
        //Back to the world intercept the fill shader wants, rebuilt from the settled pair so
        //they can never disagree about which plane they describe.
        st.y0 = (st.yc - tiltLag) - st.dydx * cx - st.dydz * cz;
        fit.groundPlane = {y0: st.y0, dydx: st.dydx, dydz: st.dydz};
      }
      //How far the grid that found that plane could have been wrong, in metres of height. NOT a
      //look knob, and not free either: it is what stops an unsampled dip reading as a black
      //patch (C.fillMoments), and it is also HALF THE PETER-PANNING — the shadow's edge only
      //appears (drop + spread)*cot(altitude) metres down its own length. Keep it honest and
      //small; do not pad it "to be safe".
      //
      //⚠⚠⚠ AND IT MUST PRICE THE EXTRAPOLATION, which is the whole of Dante's square. The
      //provider fits its plane to a grid sized from `extent` — a LIGHT-SPACE width — but the
      //quad paints that plane across the cascade's GROUND footprint, and the ground under a
      //light-space box stretches by 1/sin(altitude) along the sun. At 14.4 degrees cascade 0
      //was fitted over 20 m and painted across 64 m: **extrapolated 3.2x past its own samples**,
      //where a 0.088 tilt is 1.95 m of height error against 0.19 m of spread. The baseline
      //ended up ABOVE the ground and the whole footprint read occluded.
      //
      //⚠ AND IT IS INVISIBLE AT NOON — reach 8 m against 10 m of support, no extrapolation at
      //all — which is why this only ever showed at a low sun, and why it appeared a few seconds
      //after load: before the height tiles are resident the fit DECLINES (under 60% finite) and
      //there is no plane to be wrong.
      if(plane){
        var supportM = (obj && rp.supportM > 0) ? rp.supportM : (c.cfg.extent * 0.5);
        var sinA0 = Math.max(this._sunDir.y, 0.02);
        var reachM = (c.cfg.extent * 0.5) / sinA0;
        var over = Math.max(0, reachM - supportM);
        //The tilt is the rate at which extrapolating costs height. Straight multiplication:
        //this is an error bound, not a model.
        spread += Math.sqrt(st.dydx * st.dydx + st.dydz * st.dydz) * over;
      }
      fit.floorSpread = spread;
      fits.push(fit);
      var sunOld = !c.rendered || C.sunMoved(c.sun, this._sunDir, this.cfg.sunEpsDeg);
      //KEY HYSTERESIS. The snapped key changes every time the camera crosses one texel -- 2.3 cm
      //for cascade 1 -- so a walking camera kept a 4096² cascade re-rendering every frame. But a
      //rendered cascade's matrix is stored with it (c.matrix), so an old key is still exactly
      //right in world space; all that drifts is where its box is centred. Re-render once the
      //drift reaches KEY_DRIFT_FRACTION of the extent: 12.5 cm for cascade 0, 0.75 m for 1,
      //8 m for 2 -- nothing next to how far the cascades overlap -- and the lattice it lands on
      //is the same one, so there is no crawl. Measured walking at 4K: one 4096² cascade a
      //frame down to a few a second.
      var KEY_DRIFT_FRACTION = 1 / 128;
      var driftTexels = c.cfg.mapSize * KEY_DRIFT_FRACTION;
      var keyOld = !c.rendered || !c.key ||
                   Math.max(Math.abs(c.key.r - fit.key.r), Math.abs(c.key.u - fit.key.u)) >= driftTexels;
      var OBJECT_REFRESH_FRAMES = 4;
      var objOld = !!c.objectsDirty &&
                   (this._tickFrame - (c.renderedFrame || 0)) >= (OBJECT_REFRESH_FRAMES << i);
      if(sunOld) sunStale = true;
      if(sunOld || keyOld || objOld || c.forced) stale.push(i);
    }

    //WHO IS CALLING. A refresh call follows a partial invalidateShadows (an avatar that has just
    //posed); an ordinary call is the director's tick. While a refresher is live (seen within the
    //last couple of frames) the ordinary call skips the hero and the forced cascades — the
    //refresh call later this same frame draws them with the pose that is actually about to be
    //drawn — and the refresh call skips the round-robin, so each frame pays for it once.
    var refreshCall = !!this._refreshPending;
    this._refreshPending = false;
    if(!refreshCall) this._refresherAge = (this._refresherAge || 0) + 1;
    if(!refreshCall) this._tickFrame = (this._tickFrame || 0) + 1;
    var refresherLive = refreshCall || this._refresherAge <= 2;

    //THE HERO CASCADE, EVERY FRAME AND BEFORE THE CASCADES. Unconditional because he animates
    //in place: "did the camera cross a texel" is the cascades' staleness question and the wrong
    //one for a character, whose pose changes with nothing else moving at all. Once per frame,
    //though: from the refresh call when there is a refresher, from the tick when there is not.
    if(refreshCall || !refresherLive) this._renderHero(renderer);
    var heroPub = this._heroPublish;
    this._heroPublish = false;

    var first = !this._on;   //first frame the map goes live: render everything at once, or
                             //shadows would fade in one cascade per frame
    heroPub = heroPub || moverPub;
    if(!stale.length){ this._on = true; return heroPub || !wasOn; }

    var todo;
    if(first || sunStale){
      todo = C.schedule(stale, sunStale, first, this._next).todo;
    } else {
      var forced = [], rest = [];
      for(i = 0; i < stale.length; i++){
        var ci = this.cascades[stale[i]];
        //The refresher's own cascades are its to draw: left in the tick's round-robin they
        //render twice whenever the camera also nudges their key.
        if(ci.forced) forced.push(stale[i]);
        else if(!(refresherLive && stale[i] <= this._refreshThrough)) rest.push(stale[i]);
      }
      if(refreshCall){
        todo = forced;
      } else {
        var sched = C.schedule(rest, false, false, this._next);
        this._next = sched.cursor;
        todo = (refresherLive ? [] : forced).concat(sched.todo);
      }
    }
    if(!todo.length){ this._on = true; return heroPub || !wasOn; }
    todo.sort(function(a, b){ return a - b; });

    this._renderCascades(renderer, todo, fits);
    for(i = 0; i < todo.length; i++) this.cascades[todo[i]].forced = false;
    this._on = true;
    return true;
  };

  //Wind is time-driven in the caster shader, so a cascade holding a swaying tree goes stale
  //without anything the staleness tests can see. Mark the object cascades dirty on a timer while
  //a wind-enabled caster exists; render()'s objOld test spreads the actual re-renders out.
  SunCSM.prototype._windReport = function(){
    var windy = 0, on = null;
    for(var i = 0; i < this._casters.length; i++){
      var u = this._casters[i].mat && this._casters[i].mat.uniforms;
      if(u && u.u_alandWindOn) on = u.u_alandWindOn.value;
      if(u && u.u_alandWindOn && u.u_alandWindOn.value > 0.5 &&
         u.u_alandWindPlant && u.u_alandWindPlant.value.w > 0.5) windy++;
    }
    return {refreshMs: this.cfg.windRefreshMs, casters: this._casters.length, windy: windy,
            windOn: on, fires: this._windFires || 0};
  };

  SunCSM.prototype._windRefresh = function(){
    var ms = this.cfg.windRefreshMs;
    if(!(ms > 0)) return;
    var now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
    if(this._windAt != null && now - this._windAt < ms) return;
    this._windAt = now;
    for(var i = 0; i < this._casters.length; i++){
      var u = this._casters[i].mat && this._casters[i].mat.uniforms;
      if(u && u.u_alandWindOn && u.u_alandWindOn.value > 0.5 &&
         u.u_alandWindPlant && u.u_alandWindPlant.value.w > 0.5){
        this._windFires = (this._windFires || 0) + 1;
        this.invalidateObjects();
        return;
      }
    }
  };

  SunCSM.prototype._renderCascades = function(renderer, indices, fits){
    //core/csm, per the rule the suite enforces: every prototype method that touches C
    //declares it, so no method depends on another having run first. Adding the first C.
    //call to a method that lacked this is a ReferenceError in the render loop, not a lint.
    var C = ALand.core.csm;
    var i, j;

    //Whether the cascade array's mip chain needs rebuilding once nothing is bound — see
    //where it is set below for why this is a flag rather than a list.
    var mippedArray = false;
    //Swap in the caster materials for the whole pass, restore once at the end.
    var prevMats = [];
    var kUsed = null;
    var prevCounts = [];
    for(i = 0; i < this._casters.length; i++){
      //Movers sharing this InstancedMesh sit after _castCount: leave them to their tiles.
      var cm = this._casters[i].mesh;
      prevCounts.push(cm.count);
      if(cm.isInstancedMesh) cm.count = _castCount(cm);
      prevMats.push(this._casters[i].mesh.material);
      this._casters[i].mesh.material = this._casters[i].mat;
      //The slope-scaled bias THIS pass will rasterize with, read off a real caster material
      //rather than off cfg — those are the same number only until a csmTune write has not yet
      //reached the materials. Skip the ground baseline: it is deliberately unbiased (it carries
      //its own offset along the light) and would report 0 for everybody.
      if(kUsed === null){
        var km = this._casters[i].mat;
        if(km && km.uniforms && km.uniforms.u_casterBias &&
           !(km.userData && km.userData._alandNoCasterBias)){
          kUsed = km.uniforms.u_casterBias.value.x;
        }
      }
    }

    var prevTarget = renderer.getRenderTarget();
    //Rendering a scene while three is mid-shadow-pass would recurse into its own shadow map.
    //
    //BOTH flags, not just autoUpdate. Three's shadow pass runs unless `autoUpdate === false AND
    //needsUpdate === false`, so clearing autoUpdate alone was only ever sufficient because the
    //editor left autoUpdate ON and never touched needsUpdate. Now that placed-light shadows are
    //rendered ON DEMAND (TerrainDirector.invalidateLightShadows), a pending needsUpdate would be
    //consumed by one of the renderer.render() calls below — and those run with every caster's
    //material swapped to the EVSM caster shader, so three would build its depth materials from a
    //ShaderMaterial that carries no map/alphaTest and every foliage asset would cast a solid
    //crate into the point-light maps for that frame. Restore it and let the real pass have it.
    var prevAuto = renderer.shadowMap.autoUpdate;
    var prevNeeds = renderer.shadowMap.needsUpdate;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = false;

    //DROP THE SCENE BACKGROUND FOR THE PASS. renderer.render() asks WebGLBackground to paint
    //scene.background into whatever target is bound — and a Color background FORCE-clears,
    //ignoring autoClear. The editor sets one (bridge.js paints the sky colour from the sun
    //cycle), so without this the cascade's clear is the SKY COLOUR reinterpreted as EVSM
    //moments. Mostly that reads as M1 < 1 and the no-occluder guard quietly saves us — but a
    //bright sky lands on M1 >= 1, which is a phantom occluder at the near plane, and the
    //whole world falls into shadow. (Three's own shadow map sidesteps this by never calling
    //renderer.render at all.)
    var prevBg = this.scene.background;
    this.scene.background = null;
    //...AND THE FOG. These casters draw moments, not colour, so fog never reaches the map, but
    //three keys every program on whether the scene HAS fog. Above water a-starry-sky mounts
    //none; underwater a-water mounts its ocean fog, so the first dive compiled every caster
    //program a second time, identical but for that bit (sunken-shores, 2026-12-07).
    var prevFog = this.scene.fog;
    this.scene.fog = null;

    //autoClear OFF for the whole pass: every renderer.render() below would otherwise clear the
    //target it is about to draw into, and the first thing we draw into each cascade is the
    //far-plane baseline the casters need to sit on top of. We clear explicitly instead.
    var prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    for(j = 0; j < indices.length; j++){
      var ci = indices[j];
      var c = this.cascades[ci];
      var fit = fits[ci];
      var cam = c.camera;

      cam.position.set(fit.position.x, fit.position.y, fit.position.z);
      cam.lookAt(fit.centre.x, fit.centre.y, fit.centre.z);
      cam.near = fit.near;
      cam.far = fit.far;
      cam.updateMatrix();
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();
      cam.matrixWorldInverse.copy(cam.matrixWorld).invert();

      c.matrix.identity()
        .multiply(this._texSpace)
        .multiply(cam.projectionMatrix)
        .multiply(cam.matrixWorldInverse);

      renderer.setRenderTarget(c.target, c.layer);
      //Depth only. The COLOUR baseline is painted by the quad below, not by the clear — the
      //clear cannot carry these values honestly (see FILL_FRAG).
      renderer.clear(false, true, false);
      //PER CASCADE, INSIDE THE LOOP. The fill scene and its material are shared by all three
      //cascades, so the ramp has to be pushed for each one — each fits its own slab, its own
      //camera and its own ground floor. `groundFill` off, or a caller that named no floor, or a
      //degenerate sun leaves u_fillOn at 0 and the quad paints the old far-plane constant.
      //⚠ THE PLANE AND THE MESH ARE ALTERNATIVES, NOT LAYERS. Where the ground is drawn as
      //geometry the fitted plane has nothing left to do, and painting both would put a second,
      //WRONGER baseline over the right one. The plane survives only for the cascades the mesh
      //declines (the wide ones), where it is what shipped.
      //⚠ THREE ALTERNATIVES NOW, STILL NOT LAYERS. The terrain drawing itself supersedes both
      //older baselines wherever it reaches, for the same reason the plane superseded the far
      //plane: a wronger baseline painted over the right one is worse than either alone.
      var terrainWillDraw = this._terrainCasterCovers(c);
      var meshWillDraw = !terrainWillDraw && !!(this.heightAt && this.cfg.groundFill !== false &&
                            c.cfg.extent <= ((this.cfg.groundMeshMaxExtent == null)
                              ? C_GROUND_MAX_EXTENT : this.cfg.groundMeshMaxExtent));
      var fillZ = (this.cfg.groundFill === false || meshWillDraw || terrainWillDraw) ? null
                : C.groundFillZ(fit, fit.groundPlane, fit.floorSpread);
      //⚠⚠ AND DECLINE IT WHEN IT COSTS MORE THAN IT IS WORTH. The baseline spans +/- s around
      //the plane, so it reaches s metres toward the light; on the outer cascades the honest
      //spread of a plane fitted to rolling terrain is METRES, the baseline reaches the
      //receivers, and the whole footprint darkens into a hard-edged square that follows the
      //camera. See C.DEFAULTS.maxFillPeterPanM for the measured numbers. The far-plane
      //baseline is the old behaviour: a harder edge, not a wrong one.
      if(fillZ){
        var sinA = Math.max(this._sunDir.y, 1e-4);
        var cot = Math.sqrt(Math.max(0, 1 - sinA * sinA)) / sinA;
        var slabM = fit.far - fit.near;
        c.fillPeterPanM = fillZ.s * sinA * slabM * cot * 2;
        var cap = (this.cfg.maxFillPeterPanM == null)
          ? C.DEFAULTS.maxFillPeterPanM : this.cfg.maxFillPeterPanM;
        //⚠⚠ AND DECLINE IT WHEN THE PLANE DOES NOT FIT INSIDE THE SLAB. This is the one that
        //actually mattered, and `inFront` reported it TRUE from the very first reading while I
        //chased the spread instead.
        //
        //`half * cotθ` — the ground's own depth span through a low-sun frustum — is a TERM IN
        //THE SLAB, so the fitted plane necessarily fills most of it, and at a low enough sun it
        //fills all of it and runs off the near end. FILL_FRAG bails per fragment for z <= 0, but
        //z = 0.01 is just as wrong: a baseline that close to the light is an occluder in front
        //of every receiver behind it, and the whole footprint goes dark. Cascade 0 is 16 m
        //across but at 14.4 deg the ground stretches 1/sin = 4x, so that darkness lands as a
        //64 m patch — Dante's square, photographed for three rounds.
        //⚠ AND A TIGHTER SLAB MAKES THIS MORE LIKELY, NOT LESS: the phantom 29 m caster was
        //accidentally protecting the fill by inflating the slab it had to fit inside. Fixing
        //the pad without this would have made the square WORSE.
        var lo = fillZ.zc - 0.5 * (Math.abs(fillZ.zu) + Math.abs(fillZ.zv));
        if(lo <= FILL_NEAR_MARGIN){
          fillZ = null; c.fillDeclined = true; c.fillReason = 'plane reaches the near plane';
        } else if(cap > 0 && c.fillPeterPanM > cap){
          fillZ = null; c.fillDeclined = true; c.fillReason = 'costs too much peter-pan';
        } else { c.fillDeclined = false; c.fillReason = null; }
      } else { c.fillDeclined = false; c.fillPeterPanM = 0; c.fillReason = null; }
      var fu = this._fillMat.uniforms;
      if(fillZ){
        fu.u_fillZ.value.set(fillZ.zc, fillZ.zu, fillZ.zv);
        fu.u_fillS.value = fillZ.s;
        fu.u_fillOn.value = 1;
      } else fu.u_fillOn.value = 0;
      c.fillZ = fillZ;
      renderer.render(this._fillScene, this._blurCam);

      //⚠ THE GROUND, AS GEOMETRY, BETWEEN THE BASELINE AND THE CASTERS. See _groundMesh: this
      //is the fitted plane's replacement, and it is the real ground rather than a model of it.
      //Depth-tested and depth-writing, unlike the prefill quad, so a caster standing on it wins
      //— which is exactly what EVSM wants, the NEAREST occluder.
      var gm = terrainWillDraw ? null : this._groundMesh(c, fit);
      c.groundOn = !!gm;
      if(gm){
        if(!this._groundScene){ this._groundScene = new THREE.Scene(); }
        if(this._groundScene.children[0] !== gm){
          this._groundScene.clear();
          this._groundScene.add(gm);
        }
        renderer.render(this._groundScene, cam);
      }
      //⚠ BEFORE THE SCENE RENDER, AND FOLDED INTO IT. The patches join the object casters on
      //layer 7 for the duration of this one call rather than getting a render of their own:
      //one pass, one depth buffer, and a caster standing on the ground wins the depth test
      //against it — which is what EVSM wants, the nearest occluder.
      c.terrainOn = this._beginTerrainCasters(c, fit) > 0;
      renderer.render(this.scene, cam);
      this._endTerrainCasters();

      //Same-size scratch: no resampling in the ping-pong (see _blurs).
      var scratch = this._blurs[c.cfg.mapSize];
      //PER-AXIS AND ELEVATION-CORRECTED. The kernel is measured in the MAP but seen on the
      //GROUND, and this camera looks along the sun — so at a low sun its image plane is nearly
      //perpendicular to the grass and the kernel smears sideways off the caster's feet. That
      //smear is what reads as peter-panning: measured at 13.9 degrees of altitude, cascade 1's
      //reach lands 39 cm along the ground rather than the 9 cm it is nominally worth.
      //
      //ONLY ONE AXIS STRETCHES. The camera's right vector is horizontal and maps 1:1; the
      //vertical component lives entirely in its up vector. So the two strides are computed
      //separately (C.blurStrides), and the correction is floored so a sunset cannot blur to
      //nothing and hand the silhouette back its sampling grid.
      var be = cam.matrixWorld.elements;
      _blurRight.set(be[0], be[1], be[2]);
      _blurUp.set(be[4], be[5], be[6]);
      var bstr = C.blurStrides(_blurRight, _blurUp, this._sunDir,
                               this.cfg.blurStride, this.cfg.blurMinFrac);
      var texelX = bstr.x / c.cfg.mapSize;
      var texelY = bstr.y / c.cfg.mapSize;
      //Pass 1 reads THIS CASCADE'S LAYER out of the array into the 2D scratch; pass 2 reads
      //the scratch (an ordinary texture, so the original material) back into the layer.
      this._blurMatArr.uniforms.u_layer.value = c.layer;
      this._blurMatArr.uniforms.blurDirection.value.set(texelX, 0);
      renderer.setRenderTarget(scratch);
      renderer.render(this._blurSceneArr, this._blurCam);

      this._blurMat.uniforms.sourceTexture.value = scratch.texture;
      this._blurMat.uniforms.blurDirection.value.set(0, texelY);
      renderer.setRenderTarget(c.target, c.layer);
      renderer.render(this._blurScene, this._blurCam);

      c.key = fit.key;
      c.sun = {x: this._sunDir.x, y: this._sunDir.y, z: this._sunDir.z};
      //The receiver needs the slab in METRES to turn a normalized depth gap into a real
      //occluder-receiver distance, which is what sizes a penumbra. Published per cascade
      //because each one fits its own slab (local relief + the casters standing in it).
      c.slabM = fit.far - fit.near;
      c.texelM = fit.texel;
      //The mip chain the contact hardening samples has to be rebuilt — level 0 just
      //changed, and a stale chain would soften a shadow using occluders from several
      //frames ago. NOT here, though: this target is still the bound framebuffer, and
      //generating mipmaps for a texture attached to the bound FBO is undefined in GL.
      //Done once the loop has unbound, below.
      //⚠ A FLAG, NOT ONE ENTRY PER CASCADE. generateMipmap on a 2D_ARRAY rebuilds EVERY
      //layer, so a list would redo all three once per re-rendered cascade — three times
      //over in the frame a sun move invalidates them all. One call after the loop, and it
      //is still less work than the old 8192 cascade mipping on its own.
      mippedArray = true;
      //WHAT THIS PASS ACTUALLY USED — the provenance of the moments now sitting in the texture.
      //⚠ Every caster-side number in the csmTune report used to be derived from `cfg`, so the
      //report echoed back whatever you had just set whether or not the map had re-rendered with
      //it. That makes a knob UNFALSIFIABLE FROM ITS OWN REPORT, and it is how six inert knobs
      //survived to be A/B'd by eye (2026-08-28: `blurMinFrac` read back as 0.7 while the texture
      //still held 0.35). Anything caster-side that is worth tuning belongs here, and the report
      //compares these against cfg rather than reprinting cfg.
      c.asRendered = {
        blurX: bstr.x, blurY: bstr.y,
        blurStride: this.cfg.blurStride, blurMinFrac: this.cfg.blurMinFrac,
        expC: this.cfg.expC,
        casterK: kUsed,
        passes: (c.asRendered ? c.asRendered.passes : 0) + 1
      };
      c.rendered = true;
      c.renderedFrame = this._tickFrame || 0;
      c.objectsDirty = false;
    }

    //Belt and braces: the loop restores after each cascade's render, and this catches a pass
    //that left early. A patch left on layer 7 with a moments shader on it draws the SCENE as
    //EVSM garbage, which is a loud enough failure to be worth two lines.
    this._endTerrainCasters();
    this.scene.background = prevBg;
    this.scene.fog = prevFog;
    renderer.autoClear = prevAutoClear;
    renderer.shadowMap.autoUpdate = prevAuto;
    renderer.shadowMap.needsUpdate = prevNeeds;
    renderer.setRenderTarget(prevTarget);
    //Now that nothing is bound, build the mip chain the contact hardening samples.
    if(mippedArray) this._buildMips(renderer, this._csmArray.texture, true);
    for(i = 0; i < this._casters.length; i++){
      this._casters[i].mesh.material = prevMats[i];
      if(this._casters[i].mesh.isInstancedMesh) this._casters[i].mesh.count = prevCounts[i];
    }
  };

  //--- TUNE THE EVSM CONSTANTS LIVE ------------------------------------------------------
  //THE CONSTANTS THAT SHAPE THE PENUMBRA CANNOT BE JUDGED FROM A TEST. expC decides how tight
  //the Chebyshev bound is, lightBleed decides how much of the loose end gets crushed to black,
  //and the only place either one means anything is on a shadow edge on screen. Sweeping them by
  //editing a file and reloading is four minutes a value; this is one line.
  //
  //⚠ expC HAS TO REACH THREE PLACES AT ONCE and they must agree exactly: the CASTER writes the
  //moments with it (u_expC, per caster material), the prefill quad bakes the far-plane moments
  //with it, and BOTH receivers read it out of params.x. Set one and not the others and every
  //shadow reads as either fully lit or fully black, which looks like a broken shader rather
  //than a mismatched constant. That is why this is a function and not a note saying "also
  //remember to".
  //
  //  ALand.debug.csmTune({expC: 20})            — tighter bound, less bleed to crush
  //  ALand.debug.csmTune({lightBleed: 0.05})    — stop crushing the soft end
  //  ALand.debug.csmTune({groundFill: 0})       — the far-plane baseline back; A/B the penumbra
  //  ALand.debug.csmTune({fillMargin: 0.1})     — softer edge, at the risk of a phantom in a dip
  //  ALand.debug.csmTune({blurMinFrac: 0.2})    — less sunset peter-panning, nearer to aliasing
  //  ALand.debug.csmTune({casterBias: 0})       — the self-shadow acne back, to see it
  //  ALand.debug.csmTune({shadowMorphEps: 1})   — let the terrain's morph go stale (the old bug)
  //  ALand.debug.csmTune({terrainCasterSkirts: 1}) — the patch-edge skirt walls back as casters
  //  ALand.debug.csmTune()                      — just report what is set now
  //
  //⚠ ONE EXPONENT SERVES BOTH MOMENTS HERE — exp(c z) and -exp(-c z). Raising it sharpens the
  //positive half but drives the negative half toward zero, where `minVariance` (1e-4) floors it
  //and its Chebyshev bound saturates at "lit", quietly turning EVSM4 into EVSM2. That is a
  //legitimate configuration, not a failure, but it means the useful range of expC is not simply
  //"up to the format ceiling" (44.36 for the float32 targets this allocates; the 5.0 default is
  //the HALF-float ceiling of 5.54, which is what the old comment here had confused it with).
  //Sweep it and look, rather than trusting either number.
  ALand.debug = ALand.debug || {};
  //⚠⚠ EVERY CASTER-SIDE KNOB MUST CALL invalidateShadows(), AND SIX OF THEM DID NOT (2026-08-28).
  //There are two kinds of constant in here and they behave completely differently when tuned:
  //
  //  RECEIVER-SIDE (lightBleed, minVariance, maxMip, sunAngular) travel as uniforms and are read
  //    fresh every frame. Setting them is enough; the next frame already shows the change.
  //  CASTER-SIDE (expC, blurStride, blurMinFrac, groundFill, fillMargin, maxFillPeterPanM) are
  //    BAKED INTO THE STORED MOMENTS or applied by the blur pass at render time. The cascades are
  //    only re-rendered when the sun moves or the camera crosses a texel, so without an explicit
  //    invalidate the knob does NOTHING until something unrelated happens to trigger a render.
  //
  //That is not a subtle failure — it reads as "that knob is inert", and it silently invalidates
  //any A/B done with it. Worse for expC: the receiver picks the new exponent up IMMEDIATELY while
  //the stored moments still hold the old one, so the two disagree and every shadow goes fully lit
  //or fully black until a re-render happens to fix it.
  ALand.debug.csmTune = function(opts, director){
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var comp = el && el.components && el.components['land-terrain'];
      director = (comp && comp.director) || null;
    }
    var csm = director && director.sunCSM;
    if(!csm){ console.warn('[a-land] csmTune: no sun CSM'); return null; }
    opts = opts || {};
    var C = ALand.core.csm, changed = [];

    if(opts.expC != null){
      var c = Math.max(0.5, Math.min(44.0, +opts.expC));
      csm.cfg.expC = c;
      //1. every caster material that already exists
      for(var i = 0; i < csm._casters.length; i++){
        var mu = csm._casters[i].mat && csm._casters[i].mat.uniforms;
        if(mu && mu.u_expC) mu.u_expC.value = c;
      }
      //2. the prefill quad's far-plane baseline
      csm._recomputeClear();
      //⚠ CASTER-SIDE: this is baked into the stored moments (or applied by the blur pass),
      //not read per-frame by the receiver — so without a re-render the knob is INERT and
      //reads as 'that did nothing'. sun-csm.test.js pins every caster-side knob for this.
      csm.invalidateShadows();
      changed.push('expC=' + c);
    }
    if(opts.lightBleed != null){
      csm.cfg.lightBleed = Math.max(0, Math.min(0.95, +opts.lightBleed));
      changed.push('lightBleed=' + csm.cfg.lightBleed);
    }
    //THE CASTER'S SLOPE-SCALED BIAS, LIVE — the knob for a character that shadows ITSELF.
    //
    //  csmTune({casterBias: 0})     — the old behaviour back; A/B the acne directly
    //  csmTune({casterBias: 1})     — over-biased, to see what it costs a real cloth fold
    //
    //⚠ EVERY CASCADE MUST BE RE-RENDERED, exactly as for expC: the moments already stored were
    //written at the old bias and mean nothing under the new one. Without the invalidate the
    //knob looks inert until something else happens to move the sun.
    //⚠ The ground baseline material is skipped on purpose (_groundBaselineMaterial).
    if(opts.casterBias != null){
      var cbk = Math.max(0, Math.min(8, +opts.casterBias));
      csm.cfg.casterBias.k = cbk;
      for(var ci = 0; ci < csm._casters.length; ci++){
        var cm = csm._casters[ci].mat;
        if(cm && cm.uniforms && cm.uniforms.u_casterBias &&
           !(cm.userData && cm.userData._alandNoCasterBias)) cm.uniforms.u_casterBias.value.x = cbk;
      }
      csm.invalidateShadows();
      changed.push('casterBias=' + cbk);
    }
    if(opts.minVariance != null){
      csm.cfg.minVariance = Math.max(1e-8, +opts.minVariance);
      changed.push('minVariance=' + csm.cfg.minVariance);
    }
    //THE BASE BLUR WIDTH, LIVE. Separate question from the mip above: `maxMip: 0` still leaves
    //a fixed 5-texel Gaussian, which at cascade 0's 26-degree geometry is 4.4 cm on the ground —
    //already "a couple of inches". So if turning contact hardening off does NOT clean up the
    //block size, this is the next knob and not the mip.
    //
    //⚠ TRADE, NOT A FIX: the blur is the only thing hiding the sampling grid. Narrow it and the
    //silhouette goes back to stair-steps; widen it and the shadow smears off its caster's feet
    //(the peter-panning, which is this kernel seen edge-on at a low sun). There is no setting
    //that wins both — that is why the elevation correction in C.blurStrides exists.
    //
    //  csmTune({blurStride: 0.5})   — half the reach
    //  csmTune({blurStride: 2})     — double it
    if(opts.blurStride != null){
      csm.cfg.blurStride = Math.max(0.05, Math.min(8, +opts.blurStride));
      //⚠ CASTER-SIDE: this is baked into the stored moments (or applied by the blur pass),
      //not read per-frame by the receiver — so without a re-render the knob is INERT and
      //reads as 'that did nothing'. sun-csm.test.js pins every caster-side knob for this.
      csm.invalidateShadows();
      changed.push('blurStride=' + csm.cfg.blurStride);
    }

    //CONTACT HARDENING, LIVE — and `maxMip: 0` turns it OFF, which is the single most useful
    //experiment on this whole system.
    //
    //WHY IT IS THE SUSPECT. It is the only filter here whose WIDTH VARIES per fragment: it
    //estimates the occluder-receiver gap from the moments and picks a mip, up to 32x the texel
    //at mip 5. The estimate runs on `pLit`, which only carries information IN THE PENUMBRA —
    //and the gap is a normalized depth difference multiplied by the cascade's SLAB, which at a
    //low sun is tens of metres for a 16 m cascade. So a small wobble in the estimate is metres
    //of gap, which is whole mip levels, which is a visibly different block size on neighbouring
    //fragments. Blocky patches in the transition band, "ringing" rather than a gradient, and
    //shimmer as anything moves are all the same symptom of a per-fragment mip that is not
    //stable. Turn it off and the shadow falls back to a fixed-width filter at mip 0.
    //
    //  csmTune({maxMip: 0})     — off; is the blockiness this?
    //  csmTune({maxMip: 2})     — capped at 4x the texel instead of 32x
    //  csmTune({maxMip: 5})     — back to the default
    //  csmTune({sunAngular: 0}) — the same thing by a different route (no penumbra to grow)
    if(opts.maxMip != null){
      C.MAX_PENUMBRA_MIP = Math.max(0, Math.min(8, +opts.maxMip));
      changed.push('maxMip=' + C.MAX_PENUMBRA_MIP);
    }
    if(opts.sunAngular != null){
      //The sun's angular diameter in radians (0.0093 = 0.53 degrees, the real one). Bigger
      //widens every penumbra; zero removes contact hardening's input entirely.
      C.SUN_ANGULAR = Math.max(0, +opts.sunAngular);
      changed.push('sunAngular=' + C.SUN_ANGULAR);
    }

    //THE PENUMBRA A/B, and the one to run first on any "the shadow edge is a cliff" report.
    //`groundFill: 0` paints the old far-plane baseline, `1` paints the ground plane under the
    //cascade (FILL_FRAG / core/csm.groundFillZ). Nothing else about the pipeline changes, so
    //whatever moves between the two IS this. Off is what nine rounds of shadow work were
    //looking at; `csmTune().fillZ` says whether it is actually engaged.
    if(opts.groundFill != null){
      csm.cfg.groundFill = !!(+opts.groundFill);
      //⚠ CASTER-SIDE: this is baked into the stored moments (or applied by the blur pass),
      //not read per-frame by the receiver — so without a re-render the knob is INERT and
      //reads as 'that did nothing'. sun-csm.test.js pins every caster-side knob for this.
      csm.invalidateShadows();
      changed.push('groundFill=' + csm.cfg.groundFill);
    }

    //THE FILL'S OWN COST CAP, in metres of peter-pan. A cascade whose fitted plane is loose
    //enough to cost more than this declines the fill and paints the old far-plane baseline.
    //  csmTune({maxFillPeterPanM: 0})    — never decline (the pre-2026-08-28 behaviour)
    //  csmTune({maxFillPeterPanM: 0.5})  — tighter: cascade 0 stands down at low sun too
    //Read `fillZ[i].declined` back to see which cascades it caught.
    //THE GROUND BASELINE MESH. `0` disables it and hands the cascades back to the fitted
    //plane, which is the A/B that says whether the mesh is the thing that changed.
    //  csmTune({groundMeshMaxExtent: 0})     — plane everywhere (the old behaviour)
    //  csmTune({groundMeshMaxExtent: 128})   — let cascade 1 have one too
    //  csmTune({groundMeshSpacingM: 0.5})    — denser grid, if the baseline looks stepped
    //  csmTune({groundBiasM: 0.01})          — closer behind the ground; contact vs acne
    //THE TERRAIN AS ITS OWN BASELINE AND ITS OWN CASTER. This is the A/B that says whether the
    //terrain-on-terrain shadow — and the penumbra that comes with a real baseline — is what
    //changed. `0` hands every cascade back to the ground mesh and the fitted plane.
    //  csmTune({terrainCaster: 0})            — the pre-2026-09-01 baselines back
    //  csmTune({terrainCasterMaxExtent: 128}) — cascades 0 and 1 only; backs the far one out
    //  csmTune({terrainCasterBias: 0})        — the terrain's own acne back, to see it
    //  csmTune({terrainCasterBias: -1})       — hand it back to the OBJECT bias (0.6), the
    //                                           quantity 19f5940 shipped and the wrong one
    //Read `terrain[i]` back for what each cascade actually rasterized.
    if(opts.terrainCaster != null){
      csm.cfg.terrainCaster = !!(+opts.terrainCaster);
      csm.invalidateShadows();
      changed.push('terrainCaster=' + csm.cfg.terrainCaster);
    }
    if(opts.terrainCasterMaxExtent != null){
      csm.cfg.terrainCasterMaxExtent = Math.max(0, +opts.terrainCasterMaxExtent);
      csm.invalidateShadows();
      changed.push('terrainCasterMaxExtent=' + csm.cfg.terrainCasterMaxExtent);
    }
    //THE SKIRT WALLS, AS CASTERS. See C.DEFAULTS.terrainCasterSkirts: they are a crack plug for
    //the LIT image and a metres-wide phantom occluder for a low sun.
    //  csmTune({terrainCasterSkirts: 1})  — the walls back in the map, to see the bands
    if(opts.terrainCasterSkirts != null){
      csm.cfg.terrainCasterSkirts = !!(+opts.terrainCasterSkirts);
      csm.invalidateShadows();
      changed.push('terrainCasterSkirts=' + csm.cfg.terrainCasterSkirts);
    }
    //HOW STALE THE TERRAIN'S OWN MORPH MAY GET BEFORE THE CASCADES ARE RE-RENDERED. Lives on
    //the DIRECTOR, not on the CSM, because the drawn morph is the director's to know — but it
    //is a sun-shadow knob in every practical sense, so it is tuned from here.
    //  csmTune({shadowMorphEps: 0})    — re-render on any movement at all (the strict answer)
    //  csmTune({shadowMorphEps: 1})    — the gate off; the pre-2026-09-02 behaviour, to A/B it
    //Read `terrainMorph` back for what the gate is actually seeing.
    if(opts.shadowMorphEps != null){
      director.shadowMorphEps = Math.max(0, Math.min(1, +opts.shadowMorphEps));
      if(director.invalidateTerrainShadows) director.invalidateTerrainShadows();
      changed.push('shadowMorphEps=' + director.shadowMorphEps);
    }
    //A NEGATIVE VALUE HANDS IT BACK TO casterBias.k, the same way groundBiasM works.
    if(opts.terrainCasterBias != null){
      csm.cfg.terrainCasterBias = (+opts.terrainCasterBias < 0)
        ? null : Math.max(0, Math.min(8, +opts.terrainCasterBias));
      csm.invalidateShadows();
      changed.push('terrainCasterBias=' + csm.cfg.terrainCasterBias);
    }
    if(opts.groundMeshMaxExtent != null){
      csm.cfg.groundMeshMaxExtent = Math.max(0, +opts.groundMeshMaxExtent);
      csm.invalidateShadows();
      changed.push('groundMeshMaxExtent=' + csm.cfg.groundMeshMaxExtent);
    }
    if(opts.groundMeshMaxVerts != null){
      csm.cfg.groundMeshMaxVerts = Math.max(64, +opts.groundMeshMaxVerts);
      csm.invalidateShadows();
      changed.push('groundMeshMaxVerts=' + csm.cfg.groundMeshMaxVerts);
    }
    if(opts.groundMeshSpacingM != null){
      csm.cfg.groundMeshSpacingM = Math.max(0.05, +opts.groundMeshSpacingM);
      csm.invalidateShadows();
      changed.push('groundMeshSpacingM=' + csm.cfg.groundMeshSpacingM);
    }
    //A NEGATIVE VALUE HANDS IT BACK TO THE SPACING. Without a way back, measuring the bias once
    //pins it for the rest of the page and a later spacing change stops moving it — which is the
    //failure the auto default exists to prevent.
    if(opts.groundBiasM != null){
      csm.cfg.groundBiasM = (+opts.groundBiasM < 0) ? null : Math.max(0, +opts.groundBiasM);
      csm.invalidateShadows();
      changed.push('groundBiasM=' + (csm.cfg.groundBiasM == null
        ? 'auto (from spacing)' : csm.cfg.groundBiasM));
    }
    if(opts.maxFillPeterPanM != null){
      csm.cfg.maxFillPeterPanM = Math.max(0, +opts.maxFillPeterPanM);
      //⚠ CASTER-SIDE: this is baked into the stored moments (or applied by the blur pass),
      //not read per-frame by the receiver — so without a re-render the knob is INERT and
      //reads as 'that did nothing'. sun-csm.test.js pins every caster-side knob for this.
      csm.invalidateShadows();
      changed.push('maxFillPeterPanM=' + csm.cfg.maxFillPeterPanM);
    }

    //HOW FAR UNDER THE FITTED GROUND PLANE THE BASELINE SITS, in metres — a FLOOR under the
    //fit's own residual, not a cushion. ⚠ Every centimetre of it is centimetres of shadow that
    //never gets drawn, times cot(altitude): the baseline is a virtual ground, so a caster's
    //shadow edge only appears (drop + spread)*cot(altitude) down its own length. At a 14 degree
    //sun, 0.75 m of it cost a 1.25 m boy the first THREE METRES of his 4.9 m shadow and read as
    //peter-panning that no blur setting could touch. Raise it only if a hollow shows a shadow
    //that is not there. Lives on the DIRECTOR, because the plane is the height provider's to fit.
    if(opts.fillMargin != null){
      director.sunFillMargin = Math.max(0, +opts.fillMargin);
      //⚠ CASTER-SIDE: this is baked into the stored moments (or applied by the blur pass),
      //not read per-frame by the receiver — so without a re-render the knob is INERT and
      //reads as 'that did nothing'. sun-csm.test.js pins every caster-side knob for this.
      csm.invalidateShadows();
      changed.push('fillMargin=' + director.sunFillMargin + 'm');
    }

    //THE SUNSET PETER-PAN KNOB. The elevation correction (C.blurStrides) is exact down to about
    //20 degrees and then hits this floor, so at a 5 degree sun it is leaving the kernel roughly
    //4x wider on the ground than the geometry asks for — which is the shadow smeared sideways
    //off the feet. The floor is there so the kernel never falls below a texel and hands the
    //silhouette back its own sampling grid, and THAT reason still stands; but the other half of
    //the old argument (a wide kernel erodes a small caster, because the blur drags the far-plane
    //baseline into it) is much weaker now that the baseline is the ground. Worth an A/B rather
    //than a new default: 0.35 -> 0.20 at cascade 0's 0.39 cm texel is 2.0 cm -> 1.1 cm of reach.
    if(opts.blurMinFrac != null){
      csm.cfg.blurMinFrac = Math.max(0.05, Math.min(1, +opts.blurMinFrac));
      //⚠ CASTER-SIDE: this is baked into the stored moments (or applied by the blur pass),
      //not read per-frame by the receiver — so without a re-render the knob is INERT and
      //reads as 'that did nothing'. sun-csm.test.js pins every caster-side knob for this.
      csm.invalidateShadows();
      changed.push('blurMinFrac=' + csm.cfg.blurMinFrac);
    }

    //THE EXTENT, LIVE — the one knob that changes how big a texel is on the ground, and the
    //only way to settle "is this cascade 0 or cascade 1" by experiment rather than by argument.
    //Halve it and the pixels halve IF you are in that cascade; nothing happens if you are not.
    //The texture is untouched (extent is just the ortho box), so this costs one re-fit.
    //
    //  csmTune({extent: 8})        — cascade 0 only, the usual question
    //  csmTune({extent: [8, 96]})  — cascade 0 and 1
    if(opts.extent != null){
      var ex = Array.isArray(opts.extent) ? opts.extent : [opts.extent];
      for(var e = 0; e < ex.length && e < csm.cascades.length; e++){
        if(ex[e] == null) continue;
        var v = Math.max(1, +ex[e]);
        csm.cascades[e].cfg.extent = v;
        //The ortho camera's frustum is built from the extent at construction, so it has to be
        //re-derived or the fit writes a matrix that disagrees with the camera it renders from.
        //⚠ `.camera`, not `.cam` — and ⚠ cascades[e].cfg is the SAME OBJECT as
        //core/csm DEFAULTS.cascades[e] (the config copy is shallow), so this writes the module
        //default too. Fine for a debug knob inside one page load; a reload resets it. Do not
        //build anything durable on this path.
        var cam0 = csm.cascades[e].camera;
        if(cam0){
          cam0.left = -v * 0.5; cam0.right = v * 0.5;
          cam0.top = v * 0.5; cam0.bottom = -v * 0.5;
          cam0.updateProjectionMatrix();
        }
        changed.push('extent[' + e + ']=' + v + ' (' +
                     (v / csm.cascades[e].cfg.mapSize * 100).toFixed(2) + ' cm/texel)');
      }
    }

    if(changed.length){
      //3. republish to BOTH receivers, and force every cascade to re-render — the stored
      //moments were written with the OLD exponent and are meaningless under the new one.
      csm.invalidateShadows(csm.cascades.length - 1);
      if(director._applyLightingUniformsAll) director._applyLightingUniformsAll();
      if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setSunShadow){
        ALand.runtime.ObjectMaterial.setSunShadow(csm.uniforms());
      }
    }
    var out = {
      expC: csm.cfg.expC, lightBleed: csm.cfg.lightBleed, minVariance: csm.cfg.minVariance,
      groundFill: csm.cfg.groundFill !== false,
      fillMargin: director.sunFillMargin == null ? 0.02 : director.sunFillMargin,
      //What the prefill quad actually painted, per cascade, last time it rendered. `null` means
      //the far-plane constant — either the knob is off, or (much more likely, and the thing to
      //check before blaming the shader) the caller's reliefProvider never named a ground floor,
      //so there is nothing to build a plane from. See the {relief, floor} contract in tick().
      //⚠ THE BASELINE IS EITHER THIS OR `fillZ`, NEVER BOTH — a cascade drawing the ground as
      //geometry has no fitted plane, and `fillZ` will read null for it. That is not the same
      //null as "the provider named no floor".
      //WHAT THE TERRAIN CASTER PASS ACTUALLY DREW. First question anyone asks of this path is
      //"is it on for this cascade", and the picture cannot answer it: terrain shadowing terrain
      //looks like terrain. ⚠ Same one-frame lag as every caster-side number below.
      terrain: csm.cascades.map(function(cc){
        if(!cc.rendered) return 'stale — not re-rendered yet, call csmTune() again';
        if(!cc.terrainOn){
          if(csm.cfg.terrainCaster === false) return 'off (terrainCaster)';
          if(!csm.patchProvider) return 'off (no patchProvider — the embedder wired none)';
          //⚠ THE DEFAULT BY REFERENCE, not a copy of the number. A report that disagrees with
          //the gate it is reporting on is the exact failure csmTune exists to not have.
          return cc.cfg.extent > (csm.cfg.terrainCasterMaxExtent == null
                ? C.DEFAULTS.terrainCasterMaxExtent : csm.cfg.terrainCasterMaxExtent)
            ? 'off (cascade too wide — keeps the far-plane constant)'
            : 'off (no patch in the footprint, or no caster twin on their materials)';
        }
        return cc.terrainStats || {on: true};
      }),
      //IS THE MAP HOLDING THE TERRAIN THAT IS ACTUALLY DRAWN? The twin shares u_cameraPos with
      //the lit material, so the morph is an input to the shadow map and drifts with camera
      //ALTITUDE and with the spawn-collapse floor — neither of which the pivot key or the
      //patch-set invalidation can see (CDLODPatch.morphSensitivity has the argument).
      //`sensPerM` is how much morphT the worst drawn patch moves per metre of camera movement;
      //`driftNow` is where it stands against `eps` right now. driftNow pinned near eps while
      //standing still would mean the gate is not firing; sensPerM 0 means nothing on screen can
      //morph at all, so there is nothing here to be stale.
      //WIND REFRESH (cfg.windRefreshMs). `casters` is how many casters exist, `windy` how many
      //of those are wind-enabled right now, `windOn` the shared bus flag, `fires` how many times
      //the timer marked the cascades dirty. windy 0 with trees swaying means the test in
      //_windRefresh is reading the wrong flag; fires stuck at 0 with windy > 0 means it is not
      //being reached; fires climbing but no re-render means the objOld rate limit is eating it.
      wind: csm._windReport(),
      terrainMorph: (director.shadowMorphEps == null) ? 'gate absent (older director)' : {
        eps: director.shadowMorphEps,
        sensPerM: +(director._shadowMorphSens || 0).toFixed(4),
        driftNow: +(director._shadowMorphDrift || 0).toFixed(4),
        movePerRenderM: (director._shadowMorphSens > 0)
          ? +(director.shadowMorphEps / director._shadowMorphSens).toFixed(2) : Infinity
      },
      groundMesh: csm.cascades.map(function(cc){
        //⚠⚠ THE REPORT CAN BE ONE FRAME BEHIND A CHANGE, and that is not cosmetic: csmTune
        //returns synchronously while invalidateShadows only marks the cascade to re-render on
        //the NEXT frame. Read immediately after a knob, the numbers describe the render BEFORE
        //it — which reads as "the change did nothing" and cost Dante an A/B (2026-08-28).
        if(!cc.rendered) return 'stale — not re-rendered yet, call csmTune() again';
        if(!cc.groundOn) return cc.cfg.extent > (csm.cfg.groundMeshMaxExtent == null
              ? 32 : csm.cfg.groundMeshMaxExtent)
          ? 'off (cascade too wide — keeps the far-plane constant)'
          : 'off (no height source, or nothing streamed under it)';
        return cc.groundStats || {on: true};
      }),
      fillZ: csm.cascades.map(function(cc){
        //⚠ A DECLINED CASCADE HAS NO fillZ, AND THAT IS NOT THE SAME AS HAVING NO PLANE. Say
        //which it is, and what it would have cost — otherwise `null` reads as "the provider
        //named no floor", a completely different thing to go and debug.
        if(!cc.fillZ){
          return cc.fillDeclined
            ? {declined: true, why: cc.fillReason || 'unknown',
               wouldCostM: +(cc.fillPeterPanM || 0).toFixed(2)}
            : null;
        }
        var alt = Math.asin(Math.max(-1, Math.min(1, csm._sunDir ? csm._sunDir.y : 1)));
        var cot = Math.cos(alt) / Math.max(Math.sin(alt), 1e-4);
        var slab = cc.slabM || 0, sinA = Math.max(Math.sin(alt), 1e-4);
        //`peterPanM` is the number that matters: the shadow's edge does not appear until this
        //far down its own length, because the baseline is a virtual ground that far under the
        //real one. It is (drop + spread) * cot(altitude), read back out of what was published.
        //⚠ `inFront` means the plane came out nearer the light than part of the slab, so the
        //quad fell back to the far-plane constant there. Not fatal any more (it used to black
        //the cascade out), but it means the fill is doing nothing over that region — the fit is
        //wrong, and an unloaded height grid is the usual reason.
        var lo = cc.fillZ.zc - 0.5 * (Math.abs(cc.fillZ.zu) + Math.abs(cc.fillZ.zv));
        return {zc: +cc.fillZ.zc.toFixed(3), zu: +cc.fillZ.zu.toFixed(3),
                zv: +cc.fillZ.zv.toFixed(3), s: +cc.fillZ.s.toFixed(4), inFront: lo <= 0, declined: false,
                spreadM: +(cc.fillZ.s * sinA * slab).toFixed(2),
                peterPanM: +(cc.fillZ.s * sinA * slab * cot * 2).toFixed(2)};
      }),
      maxMip: C.MAX_PENUMBRA_MIP, sunAngular: C.SUN_ANGULAR, blurStride: csm.cfg.blurStride,
      blurMinFrac: csm.cfg.blurMinFrac,
      //What the settling actually settled on, per cascade — the numbers to watch if the edge
      //ever starts twitching again, because a jump in either IS the twitch.
      //⚠ `yAtCentre` IS THE ONE TO READ — the height of the fitted plane under the cascade,
      //which is what "is the baseline above or below the ground" actually asks. `y0` is its
      //intercept at world (0,0), kilometres away, and reads as nonsense (243 next to a
      //character standing at -5.2). I called it "153 m above the terrain" once on that basis.
      settled: csm.cascades.map(function(cc){
        var st = cc.settled;
        return st ? {relief: +(+st.relief).toFixed(2), pad: +(+st.pad).toFixed(2),
                     //THE ONE TO READ: the baseline's height under the cascade, comparable
                     //directly against the ground you are standing on.
                     yAtCentre: st.yc == null ? null : +st.yc.toFixed(2),
                     y0: st.y0 == null ? null : +st.y0.toFixed(2),
                     tilt: st.dydx == null ? null
                         : [+st.dydx.toFixed(3), +st.dydz.toFixed(3)]} : null;
      }),
      //The widest the contact hardening may filter, as a multiple of the texel and in cm on
      //the ground — the number to compare against the block size you can actually see.
      maxFilterGroundCm: (function(){
        var c0 = csm.cascades[0];
        if(!c0) return null;
        var alt = Math.asin(Math.max(-1, Math.min(1, csm._sunDir ? csm._sunDir.y : 1)));
        var texelM = c0.cfg.extent / c0.cfg.mapSize;
        return +(texelM * csm.cfg.blurTexels * Math.pow(2, C.MAX_PENUMBRA_MIP) * 100 /
                 Math.max(Math.sin(alt), 1e-4)).toFixed(1);
      })(),
      //The caster's own slope-scaled bias. `k` in TEXELS of depth slope; 0 = the pre-2026-08-28
      //behaviour, where a character shadowed itself (0.409 lit on flat cloth at a 10 deg grazing
      //angle). The ground baseline mesh is excluded — it carries its own offset.
      casterBias: {k: csm.cfg.casterBias.k,
                   slopeClamp: csm.cfg.casterBias.slopeClamp,
                   constant: csm.cfg.casterBias.constant},
      //⚠⚠ READ THIS BEFORE BELIEVING ANY CASTER-SIDE KNOB — IT IS THE ONLY HONEST HALF OF THIS
      //REPORT. Everything above is CONFIG (what you asked for); this is what the moments now in
      //the texture were actually WRITTEN with. They differ for one frame after every caster-side
      //knob, because csmTune returns synchronously while the re-render happens next frame — so
      //`matchesConfig: false` means "call csmTune() again", not "the knob is broken". If it is
      //STILL false on the second call, the knob really is not reaching the pass, and that is a
      //bug to chase in the code rather than a picture to squint at.
      asRendered: csm.cascades.map(function(cc){
        var r = cc.asRendered;
        if(!r) return 'never rendered';
        var alt = Math.asin(Math.max(-1, Math.min(1, csm._sunDir ? csm._sunDir.y : 1)));
        var texelM = cc.cfg.extent / cc.cfg.mapSize;
        return {
          //4 taps of reach at the stride this pass used, in cm on the GROUND along the sun —
          //the number you can actually see, and the one blurMinFrac is supposed to move.
          blurGroundCm: +(4 * r.blurY * texelM * 100 /
                          Math.max(Math.sin(alt), 1e-4)).toFixed(2),
          blurStrideXY: [+r.blurX.toFixed(3), +r.blurY.toFixed(3)],
          //null means no caster carried the uniform — a pre-2026-08-28 material, or a pass in
          //which the only caster was the (deliberately unbiased) ground baseline.
          casterK: r.casterK, expC: r.expC, passes: r.passes,
          matchesConfig: r.expC === csm.cfg.expC &&
                         r.blurStride === csm.cfg.blurStride &&
                         r.blurMinFrac === csm.cfg.blurMinFrac &&
                         (r.casterK == null || r.casterK === csm.cfg.casterBias.k)
        };
      }),
      //THE HERO CASCADE — one character's own self-shadow. `null` means none is registered,
      //which is also what you see if the character's own side was never wired: it needs BOTH
      //director.setHeroShadowCaster(root, height) and, on his material,
      //ObjectMaterial.applyPhotometry(shader, {sunShadow: true, hero: true}).
      hero: (function(){
        var h = csm.hero;
        if(!h) return null;
        if(!h.rendered) return 'registered, but no pass yet — is he also an addShadowCaster?';
        var texelCm = h.texelM * 100;
        return {
          extentM: h.extent, mapSize: h.cfg.mapSize,
          texelCm: +texelCm.toFixed(3),
          slabM: +h.slabM.toFixed(2),
          passes: h.passes,
          //⚠⚠ THE NUMBER THAT SAYS WHETHER THIS IS WORKING. The box is centred on his anchor,
          //so a steady anchor means his cloth keeps its sub-texel phase — which is the entire
          //mechanism (see core/csm.DEFAULTS.hero). Read it in TEXELS: below ~0.5 the snap is
          //doing its job and any twitch left is his cloth deforming, which no snap can fix.
          //Above that the anchor is moving faster than the grid can hold and you are getting
          //little or nothing — the usual cause is passing an ANIMATED node as the root.
          anchorDriftTexels: +((h.anchorDriftM || 0) / Math.max(h.texelM, 1e-9)).toFixed(2),
          anchorDriftWorstTexels: +((h.anchorDriftMax || 0) / Math.max(h.texelM, 1e-9)).toFixed(2),
          //His body is lifted out of the ordinary cascades for his OWN lookup by this much, so
          //that his blocky cascade-0 self-shadow does not survive alongside the good one.
          selfBiasM: +(h.heightM * ((h.cfg.selfBiasScale == null)
            ? C.DEFAULTS.hero.selfBiasScale : h.cfg.selfBiasScale)).toFixed(2),
          //vs cascade 0, the thing it is replacing for him
          finerThanCascade0: +((csm.cascades[0].cfg.extent / csm.cascades[0].cfg.mapSize * 100)
                               / texelCm).toFixed(1) + 'x'
        };
      })(),
      storage: csm.cfg.storage === 'half' ? 'float16 (THREE.HalfFloatType)' : 'float32 (THREE.FloatType)',
      expCCeiling: {float16: 5.54, float32: 44.36},
      changed: changed.length ? changed.join(', ') : '(nothing — report only)'
    };
    console.log('[a-land csmTune]', out);
    return out;
  };

  //--- LOOK AT THE MAP ITSELF -------------------------------------------------------------
  //Three rounds went into guessing what a dark patch on the ground WAS from photographs of the
  //ground. That is the wrong surface to look at: everything the receiver knows came out of this
  //texture, so read the texture.
  //
  //  ALand.debug.csmPeek()        — all cascades, side by side, pinned to the corner
  //  ALand.debug.csmPeek(0)       — just cascade 0
  //  ALand.debug.csmPeek(0, 512)  — at a chosen size
  //  ALand.debug.csmPeek(null, 0) — take it back down
  //
  //Shows M1, the first warped moment: exp(expC * z), z measured FROM THE LIGHT. So
  //**DARK = near the light = an occluder**, and **WHITE = the far plane = empty**. (I published
  //this legend backwards the first time and it inverts every reading — the empty cascades are
  //the white ones.) A cascade that is uniformly white has nothing in it at all; a full-range
  //ramp is the ground-fill plane, and a ramp that reaches BLACK is a fill sitting on the near
  //plane, where it shadows everything behind it.
  //⚠ The pixels are read back off the GPU, which stalls the pipe — this is a debug call, not
  //something to leave running.
  ALand.debug.csmPeek = function(which, size, director){
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var comp = el && el.components && el.components['land-terrain'];
      director = (comp && comp.director) || null;
    }
    var csm = director && director.sunCSM;
    if(!csm){ console.warn('[a-land] csmPeek: no sun CSM'); return null; }
    var host = document.getElementById('aland-csm-peek');
    if(size === 0){ if(host) host.remove(); return null; }
    //⚠ `director.sceneEl.renderer` — the director does not own one. Everything else in this
    //file that needs a renderer is HANDED one by tick(); this is the only path that has to go
    //and find it.
    var renderer = (director.sceneEl && director.sceneEl.renderer) || director.renderer || null;
    if(!renderer){ console.warn('[a-land] csmPeek: no renderer'); return null; }

    var px = size > 0 ? size : 256;
    if(!host){
      host = document.createElement('div');
      host.id = 'aland-csm-peek';
      host.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;display:flex;' +
                           'gap:6px;background:#111;padding:6px;border:1px solid #444;font:' +
                           '11px monospace;color:#ccc';
      document.body.appendChild(host);
    }
    host.innerHTML = '';

    var list = (which == null) ? csm.cascades.map(function(_, i){ return i; }) : [which];
    var out = [];
    for(var k = 0; k < list.length; k++){
      var i = list[k], c = csm.cascades[i];
      if(!c || !c.target) continue;
      var n = c.cfg.mapSize;
      //⚠ READ THE WHOLE MAP AT ITS OWN SIZE, then downsample on the CPU. Reading a sub-rect
      //would show a corner and call it the cascade, and reading into a smaller buffer is not a
      //thing readRenderTargetPixels does.
      var buf = new Float32Array(n * n * 4);
      try {
        //7th argument is the layer for an array target (three routes it through
        //framebufferTextureLayer). Without it every cascade would read back cascade 0.
        renderer.readRenderTargetPixels(c.target, 0, 0, n, n, buf, c.layer);
      } catch(e){
        console.warn('[a-land] csmPeek: could not read cascade ' + i, e);
        continue;
      }
      //M1 spans [1, exp(expC)] by construction, so normalise against that rather than against
      //the frame's own min/max — otherwise an empty cascade auto-scales its noise to full
      //contrast and looks like it is full of casters.
      var lo = 1, hi = Math.exp(csm.cfg.expC), span = Math.max(1e-6, hi - lo);
      var cv = document.createElement('canvas');
      cv.width = px; cv.height = px;
      cv.style.cssText = 'image-rendering:pixelated;width:' + px + 'px;height:' + px + 'px';
      var ctx = cv.getContext('2d'), img = ctx.createImageData(px, px);
      var minV = Infinity, maxV = -Infinity, step = n / px;
      for(var y = 0; y < px; y++){
        for(var x = 0; x < px; x++){
          //Flip y: readRenderTargetPixels is bottom-up, a canvas is top-down.
          var sx = Math.min(n - 1, (x * step) | 0);
          var sy = Math.min(n - 1, ((px - 1 - y) * step) | 0);
          var v = buf[(sy * n + sx) * 4];
          if(v < minV) minV = v;
          if(v > maxV) maxV = v;
          var g = Math.max(0, Math.min(255, Math.round((v - lo) / span * 255)));
          var o = (y * px + x) * 4;
          img.data[o] = g; img.data[o + 1] = g; img.data[o + 2] = g; img.data[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      var box = document.createElement('div');
      var cap = document.createElement('div');
      cap.textContent = 'cascade ' + i + '  ' + c.cfg.extent + ' m';
      box.appendChild(cap); box.appendChild(cv);
      host.appendChild(box);
      out.push({cascade: i, extentM: c.cfg.extent, mapSize: n,
                m1Min: +minV.toFixed(3), m1Max: +maxV.toFixed(3),
                //Uniform M1 = nothing in this cascade but the baseline.
                uniform: (maxV - minV) < 1e-3, rendered: !!c.rendered});
    }
    console.log('[a-land csmPeek] DARK = an occluder NEAR THE LIGHT, WHITE = the far plane ' +
                '(empty). A full-range ramp is the ground fill; one that reaches black is a ' +
                'fill on the near plane. csmPeek(null, 0) removes it.');
    if(console.table) console.table(out);
    return out;
  };

  //--- DRAW THE CASCADE FOOTPRINTS ON THE GROUND -------------------------------------------
  //  ALand.debug.csmBounds()        — outline every cascade where it actually falls
  //  ALand.debug.csmBounds(false)   — take them away
  //
  //⚠ THE FOOTPRINT IS A SQUARE IN THE LIGHT'S BASIS, NOT THE WORLD'S, and that is the whole
  //reason to draw it rather than reason about it: it is axis-aligned to the SUN, so it appears
  //rotated by the sun's azimuth, and at a low sun the ground under it stretches by 1/sin(alt) —
  //4x at 14 degrees, so a 16 m cascade paints 64 m of hillside. A patch of ground that size is
  //not obviously "the near cascade" to anybody looking at it, which cost several rounds.
  //Lines are drawn at the terrain height so they follow the hills.
  ALand.debug.csmBounds = function(on, director){
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var comp = el && el.components && el.components['land-terrain'];
      director = (comp && comp.director) || null;
    }
    var csm = director && director.sunCSM;
    if(!csm){ console.warn('[a-land] csmBounds: no sun CSM'); return null; }
    var scene = csm.scene || (director.sceneEl && director.sceneEl.object3D);
    if(!scene){ console.warn('[a-land] csmBounds: no scene'); return null; }

    if(csm._boundsHelper){ scene.remove(csm._boundsHelper); csm._boundsHelper = null; }
    if(on === false){ return null; }

    var C = ALand.core.csm;
    var b = C.basis(csm._sunDir);
    var group = new THREE.Group();
    group.name = 'aland-csm-bounds';
    //⚠ NOT on the caster layer, or the outlines would cast shadows of their own into the very
    //maps they are drawn to explain.
    var colours = [0xff4444, 0x44ff44, 0x4488ff];
    var SEG = 48;
    for(var i = 0; i < csm.cascades.length; i++){
      var c = csm.cascades[i];
      //Same snapped centre `C.fit` uses, so the outline is where the cascade REALLY is rather
      //than where the camera is — they differ by up to a texel, and more importantly the fit
      //rounds to the lattice.
      var fit = C.fit(c.cfg, csm._sunDir, csm._tmpPivot,
                      {relief: 0, slabPad: 0, origin: csm._latticeOrigin});
      var half = fit.halfExtent, pts = [];
      for(var e = 0; e < 4; e++){
        for(var t = 0; t < SEG; t++){
          //Walk the square's perimeter in the LIGHT's basis, then drop each point onto the
          //terrain so the line follows the ground it is describing.
          var f0 = t / SEG, f1 = (t + 1) / SEG;
          var corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
          var a0 = corners[e], a1 = corners[(e + 1) % 4];
          var mk = function(f){
            var rx = (a0[0] + (a1[0] - a0[0]) * f) * half;
            var ru = (a0[1] + (a1[1] - a0[1]) * f) * half;
            var x = fit.centre.x + b.right.x * rx + b.up.x * ru;
            var z = fit.centre.z + b.right.z * rx + b.up.z * ru;
            var y = director.getHeightAt ? director.getHeightAt(x, z) : 0;
            return new THREE.Vector3(x, y + 0.15, z);
          };
          pts.push(mk(f0), mk(f1));
        }
      }
      var geo = new THREE.BufferGeometry().setFromPoints(pts);
      var mat = new THREE.LineBasicMaterial({ color: colours[i % colours.length],
                                              depthTest: false, transparent: true, opacity: 0.9 });
      var line = new THREE.LineSegments(geo, mat);
      line.renderOrder = 999;
      group.add(line);
    }
    scene.add(group);
    csm._boundsHelper = group;
    var alt = Math.asin(Math.max(-1, Math.min(1, csm._sunDir.y)));
    console.log('[a-land csmBounds] red=0 green=1 blue=2. Sun ' +
      (alt * 180 / Math.PI).toFixed(1) + ' deg, so the ground under each square stretches ' +
      (1 / Math.max(Math.sin(alt), 1e-4)).toFixed(1) + 'x along the sun. ' +
      'csmBounds(false) removes them. ⚠ STATIC — call it again after moving.');
    return csm.cascades.map(function(c){ return c.cfg.extent; });
  };

  //--- WHICH CASCADE IS SHADOWING THIS SPOT ---------------------------------------------
  //Because you cannot tell by looking, and every wrong guess about it costs a browser round.
  //A coarse, stair-stepped shadow edge and a fine one differ by which cascade the RECEIVER
  //landed in — not by anything you can see in the picture — and cascade 0 is centred on the
  //CAMERA, so the answer changes as you orbit and zoom without the character moving at all.
  //
  //Reproduces the receiver's own selection (alandCsmIn / alandCsmFade in ObjectMaterial and
  //sunObjectShadow in terrain.frag) rather than describing it, so a drift between this readout
  //and the shader is a bug in one of them and not a difference of opinion.
  //
  //  ALand.debug.csmAt()               — under the character/camera pivot
  //  ALand.debug.csmAt(x, z)           — at a world XZ, ground height looked up
  //  ALand.debug.csmAt(x, y, z)        — exactly there
  ALand.debug = ALand.debug || {};
  ALand.debug.csmAt = function(x, y, z, director){
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var comp = el && el.components && el.components['land-terrain'];
      director = (comp && comp.director) || null;
    }
    var csm = director && director.sunCSM;
    if(!csm){ console.warn('[a-land] csmAt: no sun CSM'); return null; }
    //csmAt(x, z) — two numbers mean a world XZ, which is how anyone actually has coordinates.
    if(z == null && y != null){ z = y; y = null; }
    if(x == null){
      //⚠ WORLD, NOT LOCAL. A-Frame parents the PerspectiveCamera under its entity's object3D
      //and leaves it at the origin of that parent — the entity carries the transform — so
      //`camera.position` is (0,0,0) and this silently probed the world origin, 2.3 km from
      //anything, and reported every cascade as `inside: false`. The same trap the shadow rig
      //itself hit once: read a world position with getWorldPosition, never off .position.
      var cam = director.camera;
      if(cam){
        var wp = new THREE.Vector3();
        if(cam.getWorldPosition) cam.getWorldPosition(wp); else wp.copy(cam.position);
        x = wp.x; z = wp.z;
      }
    }
    if(y == null && director.getHeightAt) y = director.getHeightAt(x, z);
    if(!isFinite(x) || !isFinite(y) || !isFinite(z)){
      console.warn('[a-land] csmAt: need a world position'); return null;
    }

    var u = csm.uniforms();
    var alt = Math.asin(Math.max(-1, Math.min(1, csm._sunDir ? csm._sunDir.y : 1)));
    var sinA = Math.max(Math.sin(alt), 1e-4);
    var C = ALand.core.csm;
    var p = new THREE.Vector4(x, y, z, 1), rows = [], chosen = null;
    for(var i = 0; i < u.count; i++){
      if(!u.matrices[i]) continue;
      var sc = p.clone().applyMatrix4(u.matrices[i]);
      var margin = u.blurTexels / u.sizes[i];
      var inside = sc.x >= margin && sc.x <= 1 - margin &&
                   sc.y >= margin && sc.y <= 1 - margin && sc.z >= 0 && sc.z <= 1;
      var d = Math.min(Math.min(sc.x - margin, (1 - margin) - sc.x),
                       Math.min(sc.y - margin, (1 - margin) - sc.y));
      var fade = Math.max(0, Math.min(1, d / (u.params[3] * (0.5 - margin))));
      var cfg = csm.cascades[i].cfg;
      var asR = csm.cascades[i].asRendered;
      var texelM = cfg.extent / cfg.mapSize;
      rows.push({
        cascade: i,
        extentM: cfg.extent,
        inside: inside,
        //1 = fully this cascade; below 1 it is CROSS-FADED with the next, which is what reads
        //as a second shadow laid over the first when the two differ in texel size by 6x.
        fadeWeight: +fade.toFixed(3),
        texelCm: +(texelM * 100).toFixed(2),
        //THE NUMBER THAT MATTERS. The map is seen edge-on at a low sun, so this is what a
        //texel actually measures across the grass.
        groundTexelCm: +(texelM * 100 / sinA).toFixed(1),
        //⚠ FROM THE LAST RENDER WHEN THERE HAS BEEN ONE, not from cfg. Deriving it from cfg
        //made this number agree with any knob you had just turned even while the texture still
        //held the old kernel. `blurFrom` says which you are reading; 'config' means the cascade
        //has not re-rendered yet, so ask again before drawing a conclusion from it.
        blurGroundCm: +(4 * (asR ? asR.blurY
                                 : C.blurStrides({x: 1, y: 0, z: 0},
                                                 {x: 0, y: Math.cos(alt), z: Math.sin(alt)},
                                                 csm._sunDir, csm.cfg.blurStride,
                                                 csm.cfg.blurMinFrac).y)
                        * texelM * 100 / sinA).toFixed(1),
        blurFrom: asR ? 'last render' : 'config (never rendered)'
      });
      if(chosen === null && inside) chosen = i;
    }
    var out = {
      at: [+x.toFixed(2), +y.toFixed(2), +z.toFixed(2)],
      sunAltitudeDeg: +(alt * 180 / Math.PI).toFixed(2),
      groundStretch: +(1 / sinA).toFixed(2),
      cascade: chosen,
      blended: chosen !== null && rows[chosen].fadeWeight < 1,
      cascades: rows
    };
    if(out.blended){
      out.NOTE = 'cross-faded with cascade ' + (chosen + 1) + ' (weight ' +
                 rows[chosen].fadeWeight + ') — a mix of two texel sizes reads as two shadows';
    }
    console.log('[a-land csmAt]', out);
    if(console.table) console.table(rows);
    return out;
  };

  //Everything a receiver needs, in the order the shader expects. Both receivers (terrain
  //patches, which each own a cloned uniform block, and ObjectMaterial, which shares one bus)
  //read this.
  SunCSM.prototype.uniforms = function(){
    //Local, like every other method here: core/csm is resolved at CALL time rather than at
    //file load, because script order between runtime/terrain and core is not guaranteed.
    var C = ALand.core.csm;
    var n = this.cascades.length;
    return {
      on: this._on ? 1 : 0,
      count: n,
      //ONE TEXTURE, THREE LAYERS. `map` is the sampler2DArray both receivers bind; the
      //layer of cascade i is simply i, which is why no `layers` array is published -- a
      //second source of truth for the identity mapping is a thing to get out of step.
      map: this._csmArray ? this._csmArray.texture : null,
      matrices: [this.cascades[0] && this.cascades[0].matrix,
                 this.cascades[1] && this.cascades[1].matrix,
                 this.cascades[2] && this.cascades[2].matrix],
      //(mapSize0, mapSize1, mapSize2) — the receiver derives its own blur-safe margin.
      sizes: [this.cascades[0] ? this.cascades[0].cfg.mapSize : 1,
              this.cascades[1] ? this.cascades[1].cfg.mapSize : 1,
              this.cascades[2] ? this.cascades[2].cfg.mapSize : 1],
      //(expC, minVariance, lightBleed, fadeFraction) — one vec4, one contract.
      params: [this.cfg.expC, this.cfg.minVariance, this.cfg.lightBleed, this.cfg.fadeFraction],
      blurTexels: this.cfg.blurTexels,
      //CONTACT HARDENING (core/csm's blockerDepth/penumbraTexels/penumbraMip). The slab in
      //metres turns a normalized depth gap into an occluder-receiver distance; the texel in
      //metres turns the resulting penumbra into a mip level. Zero until a cascade has been
      //fitted, which the receiver reads as "no softening" rather than as a bad number.
      slabs: [this.cascades[0] ? (this.cascades[0].slabM || 0) : 0,
              this.cascades[1] ? (this.cascades[1].slabM || 0) : 0,
              this.cascades[2] ? (this.cascades[2].slabM || 0) : 0],
      texels: [this.cascades[0] ? (this.cascades[0].texelM || 0) : 0,
               this.cascades[1] ? (this.cascades[1].texelM || 0) : 0,
               this.cascades[2] ? (this.cascades[2].texelM || 0) : 0],
      //(sun angular diameter, max mip) — the two knobs of the softening itself.
      soften: [C.SUN_ANGULAR, C.MAX_PENUMBRA_MIP],

      //THE HERO CASCADE. `heroMat` is handed out BY REFERENCE, not copied, and that is
      //deliberate: it is re-derived every frame (the box rides the character), so a receiver
      //that copied it would need re-publishing 60 times a second, which for the terrain means
      //walking every patch's uniform block. Sharing the Matrix4 instance costs nothing and the
      //bus already works this way. ⚠ It is exactly the sharing THREE.UniformsUtils.merge()
      //destroys by deep-copying — anything that merges these uniforms gets a frozen pose.
      heroOn: (this.hero && this.hero.rendered) ? 1 : 0,
      heroMap: this.hero ? this.hero.target.texture : null,
      heroMat: this.hero ? this.hero.matrix : null,
      heroSize: this.hero ? this.hero.cfg.mapSize : 1,
      heroSlab: this.hero ? (this.hero.slabM || 0) : 0,
      heroTexel: this.hero ? (this.hero.texelM || 0) : 0,
      //Metres. Lifts him out of the ordinary cascades' occluder set for his OWN lookup only.
      heroSelfBias: this.hero
        ? this.hero.heightM * ((this.hero.cfg.selfBiasScale == null)
            ? C.DEFAULTS.hero.selfBiasScale : this.hero.cfg.selfBiasScale)
        : 0,
      //MOVER TILES, by reference like heroMat — see _moverSetup. null until the first mover.
      movers: this._movers ? {map: this._movers.target.texture, info: this._movers.info,
                              right: this._movers.right, up: this._movers.up, fwd: this._movers.fwd,
                              box: this._movers.box, aux: this._movers.aux} : null
    };
  };

  //What the sun shadow map is actually doing, in numbers. Shadow faults look alike from a
  //screenshot — a slab too deep, a texel too coarse, a blur eating a thin caster and a
  //stale cascade all read as "blocky and detached" — and they have nothing in common to
  //fix. This reports the four quantities that tell them apart.
  //The penumbra a `gapM` occluder-receiver gap produces in this cascade, in centimetres —
  //after the mip clamp, so it reports what the shader will really do rather than the ideal.
  SunCSM.prototype._penumbraCm = function(c, gapM){
    var C = ALand.core.csm;
    if(!c.slabM || !c.texelM) return 0;
    var texels = C.penumbraTexels(1.0, 1.0 - gapM / c.slabM, c.slabM, c.texelM);
    var mip = C.penumbraMip(texels, this.cfg.blurTexels);
    return this.cfg.blurTexels * Math.pow(2, mip) * c.texelM * 100;
  };

  SunCSM.prototype.stats = function(){
    var out = {
      on: !!this._on, enabled: !!this.enabled,
      casters: this._casters.length,
      globalPad: this._casterPad,
      floatLinear: this._floatLinear !== false,
      blurTexels: this.cfg.blurTexels,
      //Moving objects' tiles: how many are drawn, what was in range, which classes are served.
      movers: this._movers ? {tiles: this._movers.info.x, inRange: this._movers.counts,
                              classes: this._movers.state, passes: this._movers.passes} : null,
      cascades: []
    };
    for(var i = 0; i < this.cascades.length; i++){
      var c = this.cascades[i];
      var texel = c.cfg.extent / c.cfg.mapSize;
      out.cascades.push({
        extent: c.cfg.extent,
        mapSize: c.cfg.mapSize,
        texelCm: +(texel * 100).toFixed(2),
        //The blur reach in world units is the smallest caster this cascade can shadow at
        //all: anything thinner than this loses its shadow to the kernel entirely.
        blurReachCm: +(texel * this.cfg.blurTexels * 100).toFixed(1),
        padM: +this._padFor(c.cfg.extent).toFixed(2),
        //Contact hardening, reported as what it actually does: the depth slab it measures
        //gaps against, and the penumbra a 1 m and a 10 m occluder-receiver gap produce in
        //THIS cascade. A character standing on the ground is a ~1 m gap and should stay
        //near-sharp; a tree on a hillside is tens of metres and should be soft.
        slabM: +(c.slabM || 0).toFixed(1),
        softAt1mCm: +(this._penumbraCm(c, 1.0)).toFixed(1),
        softAt10mCm: +(this._penumbraCm(c, 10.0)).toFixed(1),
        rendered: !!c.rendered
      });
    }
    return out;
  };

  SunCSM.prototype.dispose = function(){
    var i;
    //One target for all three cascades now, so disposing per cascade would dispose it
    //three times.
    if(this._csmArray) this._csmArray.dispose();
    this._csmArray = null;
    for(i = 0; i < this._casters.length; i++){
      this._casters[i].mesh.layers.disable(CASTER_LAYER);
      this._casters[i].mat.dispose();
    }
    this._casters.length = 0;
    for(var k in this._blurs) if(this._blurs.hasOwnProperty(k)) this._blurs[k].dispose();
    this._blurs = {};
    if(this._movers){
      this._dropMoverMaterials();
      if(ALand.runtime.FieldAtlas) ALand.runtime.FieldAtlas.putMovers(null, 0);
      this._movers.target.dispose();
      this._movers.scratch.dispose();
      this._movers = null;
    }
    this._blurMat.dispose();
    if(this._blurMatArr) this._blurMatArr.dispose();
    this._fillMat.dispose();
    this._on = false;
  };

  ALand.runtime.terrain.TerrainSunCSM = SunCSM;
})();
