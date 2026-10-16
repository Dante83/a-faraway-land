//SkyEnvironment — the scene's specular environment, synthesised from the sun state.
//
//WHY THIS EXISTS. Nothing in an a-land scene had an environment map. `PMREMGenerator`
//appeared only in the offscreen thumbnail renderers (ObjectPreview, MaterialPreview), so
//USE_ENVMAP was never defined on a live material: three's RE_IndirectSpecular contributed
//exactly zero on every object, and terrain.frag had no indirect specular term at all.
//Every surface in the world was diffuse ambient plus an analytic sun highlight.
//
//The visible cost of that is Fresnel. Both shading paths DO have Schlick on direct light
//(terrain.frag's ggxBRDF, three's stock BRDF_GGX), but the Fresnel you actually notice
//outdoors is the sky glinting off a surface at a grazing angle — wet road, leaf gloss, the
//sheen along a receding slope. That is an INDIRECT specular effect, and with no environment
//there was nothing for a surface to reflect. Everything had sun Fresnel; nothing had sky
//Fresnel.
//
//WHY IT IS SYNTHESISED RATHER THAN RENDERED — AND WHERE THAT STOPS BEING TRUE.
//
//a-starry-sky IS real and IS vendored (examples/hello-world mounts <a-starry-sky> against
//other-libraries/a-starry-sky.v1.2.0.min.js). Its atmosphere is honest scene geometry: an
//IcosahedronGeometry(5000, 4) mesh with the Rayleigh/Mie scattering material, parked at the
//camera and added straight to the scene (AtmosphereRenderer.js:78, :170). A CubeCamera can
//absolutely be pointed at it.
//
//What is missing is the MOUNT, in the two scenes this module currently runs in: the editor
//is a flat `background="color: #87ceeb"` plus an ambient light, and a compiled build declares
//no sky at all. So in those scenes there is nothing to capture, and the environment is built
//procedurally from the same SunCycle state that already drives the sun, the ambient and the
//background — which at least guarantees it cannot disagree with them.
//
//THE SWAP PATH, CONCRETELY. When a scene does carry the dome, only _equirect() is replaced:
//put the sky mesh on its own layer and render it through a CubeCamera (NOT
//PMREMGenerator.fromScene, which would capture the terrain and the props into the reflection
//too), then hand PMREM that cubemap. The throttle, the disposal and both consumers stay
//exactly as they are. a-starry-sky also already renders a 64x64 fisheye of the real sky every
//tick for auto-exposure (MeteringSurveyRenderer) — an upper-hemisphere capture that is
//another candidate source, though it carries no ground half.
//
//BOTH HALVES, AND IT IS THE ONLY SKY — READ THIS BEFORE "FIXING" THE BRIGHTNESS.
//`scene.environment` feeds indirect diffuse (iblIrradiance) and indirect specular (radiance),
//and BOTH now reach the ground and the props. This file used to say "specular only", on the
//premise that the diffuse sky already arrived as a real ambient light — which was false for
//the sky this engine is built around: a-starry-sky mounts NO AmbientLight, only three
//HemisphereLights as its SH probe, so the diffuse dome was not double-counted, it was missing.
//
//Now that both halves land, the scene's analytic sky (an AmbientLight in a compiled build,
//a-starry-sky's hemisphere lights under a real dome) is the SAME quantity a second time, so
//the two consumers stand it down whenever an environment exists:
//  - terrain  — `analyticSky` zeroes ambientLightColor and the hemi loop when u_envOn
//  - objects  — ObjectMaterial zeroes `irradiance` at the top of its indirect hook
//The consequence for tuning: this environment's brightness is now the scene's ambient knob,
//not just its highlight knob. Raising it lifts the whole diffuse floor, and there is no
//second ambient behind it to compensate.

ALand.runtime = ALand.runtime || {};

(function(){

  //Equirect resolution, and it is NOT free to change. PMREMGenerator sizes its cube faces
  //as (equirect width / 4), and the terrain shader's CubeUV texel sizes are #defines baked
  //from TerrainMaterial.ENV_CUBE_SIZE — so the width has to stay 4x that constant or the
  //terrain samples the wrong rows of the atlas. TerrainMaterial.setEnvironment re-checks the
  //produced texture and refuses a mismatch rather than rendering garbage, but the check is a
  //backstop; this is where the two are actually kept in step.
  var CUBE = (ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.ENV_CUBE_SIZE) || 64;
  var W = CUBE * 4, H = CUBE * 2;

  //How far the sun must move before the environment is worth rebuilding, in radians of
  //altitude or azimuth. A PMREM pass is not free and setSun() runs on EVERY FRAME of a
  //Lighting-panel slider drag, so without a gate a drag would issue sixty of them a second.
  //~2 degrees is below what the eye tracks in a reflection.
  var MOVE_EPS = 0.035;
  //...and how much the sky colour must shift, summed over linear RGB. Dawn and dusk swing
  //the palette hard while the sun barely moves, so altitude alone is not enough of a test.
  var COLOR_EPS = 0.02;

  //Render layer the CAPTURE path isolates the sky onto. 7 is TerrainSunCSM's CASTER_LAYER
  //(SunCSM.CASTER_LAYER) and is the only other layer a-land claims; 8 is free.
  //
  //WHY A LAYER AND NOT PMREMGenerator.fromScene(). fromScene is the tempting one-liner and it
  //is wrong here: it renders the WHOLE scene into the cubemap, so the terrain and every placed
  //prop would end up baked into the sky reflection — expensive, and a reflection of the ground
  //is not what an environment map is for. Isolating the dome on its own layer costs one line
  //and captures exactly the sky.
  var SKY_LAYER = 8;

  var _rt = null;        //WebGLRenderTarget from PMREMGenerator — ours, and ours to dispose
  var _pmrem = null;
  var _src = null;       //the equirect DataTexture the SYNTHESISED path builds from
  var _last = null;      //the sun signature we last built at
  var _cubeRT = null;    //WebGLCubeRenderTarget the CAPTURE path renders into
  var _cubeCam = null;
  var _skySrc = null;    //an Object3D whose subtree IS the sky (a-starry-sky's dome mesh)
  var _forced = false;   //invalidate() — rebuild on the next update regardless of the throttle

  function _v(c, k){ return (c && typeof c[k] === 'number') ? c[k] : 0; }

  //--- getting underneath the dome's display transform ---------------------------------------
  //
  //THE DOME IS NOT RADIANCE. a-starry-sky v1.2.0's atmosphere shader ends with
  //
  //    combinedPass = LinearTosRGB(vec4(MyAESFilmicToneMapping(combinedPass), 1.0)).rgb;
  //
  //(src/glsl/atmosphere/atmosphere-pass.glsl:1208) and then adds blue noise. There are NO
  //three.js chunks in that shader — no <tonemapping_fragment>, no <colorspace_fragment> — so
  //those two lines ARE its output stage: what it writes is a display pixel, sRGB-encoded and
  //ACES-graded, and it ignores renderer.toneMappingExposure entirely.
  //
  //_capture() renders that into a cubemap and PMREM treats it as radiance. It is not. The sRGB
  //encode alone reads a mid sky about 2.2x hot, and the ACES rolloff flattens exactly the
  //bright horizon band where a sunset's light lives. No amount of rescaling downstream repairs
  //it: a per-channel scale absorbs a LINEAR grade, and this one is not linear.
  //
  //SO WE ASK FOR THE OTHER THING. Rather than inverting the curve, capture through a clone of
  //the dome's own material with those two lines removed. That yields the shader's raw
  //pre-grade value — true linear sky-units, unclipped, undithered — which is what an
  //environment map wants and what the irradiance integral needs to mean anything.
  //
  //WHY NOT INVERT. MyAESFilmicToneMapping is the Narkowicz fit and it does invert in closed
  //form (y = clamp(x(2.51x+0.03)/(x(2.43x+0.59)+0.14), 0, 1) gives
  //x = (0.59y - 0.03 + sqrt(-1.0127y*y + 1.3702y + 0.0009)) / (5.02 - 4.86y), finite
  //everywhere on [0,1] and equal to 7.2416 at white). Two things make it second best:
  //  - it is CLAMPED. Everything brighter than 7.2416 sky units became display white and is
  //    gone. At noon the solar aureole clips over a real solid angle, so inverting recovers a
  //    flattened disc and the rescale then over-scales the rest to compensate.
  //  - it is ILL-CONDITIONED near white. One 8-bit step below white the inverse is 6.47 against
  //    7.24 — about 12% per LSB — so the dome's own blue-noise dither, which is added AFTER the
  //    grade, becomes a 10% per-texel error in exactly the brightest region.
  //The inverse is written out above rather than implemented because if a future build defeats
  //the material swap, that formula plus a cube blit is the fallback, and it should not have to
  //be re-derived.
  //
  //Same reach-into-a-sibling caveat as _findStarrySky(): contained here, one edit to move.

  //The two lines to remove, verbatim from atmosphere-pass.glsl. Matched as exact substrings of
  //the COMPILED fragment shader — a-starry-sky assembles it by template substitution and then
  //minification never touches string CONTENTS, so both survive into the shipped build (checked:
  //the grade line appears twice in a-starry-sky.v1.2.0.min.js, once per template branch, and
  //the material carries whichever branch it was built with).
  var GRADE_LINE = 'combinedPass = LinearTosRGB(vec4(MyAESFilmicToneMapping(combinedPass), 1.0)).rgb;';
  //a-starry-sky development (2026-09) grades through a selectable skyToneMap() instead. Either
  //line is the same stage: linear radiance in, display sRGB out.
  var GRADE_LINES = [GRADE_LINE, 'combinedPass = LinearTosRGB(vec4(skyToneMap(combinedPass), 1.0)).rgb;'];
  var DITHER_LINE = 'combinedPass += (texelFetch(blueNoiseTexture, (ivec2(gl_FragCoord.xy) + temporalOffset) % 128, 0).rgb - vec3(0.5)) / vec3(128.0);';

  //CACHED BY MATERIAL, NOT AS A SINGLE SLOT. The first version held one clone plus the material
  //it came from, and rebuilt whenever the dome's material was not that one. If a-starry-sky ever
  //alternates materials on the sky mesh — and it has more than one atmosphere pass — that check
  //misses on EVERY capture, so the clone is rebuilt and the program recompiled at the capture
  //rate. A recompiling shader renders wrong for the frame it is not ready, and the capture rate
  //is ~4 Hz, which is what "the flicker triggers about five times a second" sounds like.
  //A map keyed by uuid costs nothing and makes alternation free after the first sight of each.
  var _rawByUuid = {};
  var _rawBuilds = 0;
  var _rawWarned = false;

  //Build (or reuse) the un-graded clone of `mat`. Returns null when this build's shader is not
  //the one described above, in which case the caller captures the graded dome as before.
  function _rawSkyMaterial(mat){
    if(!mat || typeof mat.fragmentShader !== 'string' || typeof mat.clone !== 'function') return null;
    if(mat.uuid && _rawByUuid[mat.uuid]) return _rawByUuid[mat.uuid];

    var src = mat.fragmentShader;
    var grade = null;
    for(var g = 0; g < GRADE_LINES.length && !grade; ++g){
      if(src.indexOf(GRADE_LINES[g]) !== -1) grade = GRADE_LINES[g];
    }
    if(!grade){
      //Not a shader we recognise. Say so ONCE — every later capture asks again (the dome's
      //material can be rebuilt) and a warning per frame would bury the console.
      if(!_rawWarned){
        _rawWarned = true;
        console.warn('[a-land] the sky dome\'s output stage is not the one SkyEnvironment ' +
                     'knows how to bypass — capturing it AS GRADED. The environment map will ' +
                     'carry that grade as if it were radiance.');
      }
      return null;
    }

    var clone = mat.clone();
    clone.fragmentShader = src.split(grade).join('//a-land: grade removed, this capture wants radiance')
                              .split(DITHER_LINE).join('//a-land: dither removed');

    //SHARE THE UNIFORMS BY REFERENCE. Material.clone() runs cloneUniforms(), which DEEP-COPIES
    //— so the clone would render one frozen instant of sky forever while the original keeps
    //being updated. Point it back at the live object. (Same failure mode as UniformsUtils.merge
    //on the terrain's shared env bus; see TerrainMaterial's note.)
    clone.uniforms = mat.uniforms;
    clone.needsUpdate = true;

    if(mat.uuid) _rawByUuid[mat.uuid] = clone;
    _rawWarned = false;
    _rawBuilds++;
    //Building a handful is normal (the dome has more than one pass). Building dozens means the
    //cache is missing every time and we are recompiling a shader in the middle of the frame.
    if(_rawBuilds <= 4 || _rawBuilds % 25 === 0){
      console.info('[a-land] capturing the sky dome underneath its display grade ' +
                   '(raw radiance; clone #' + _rawBuilds + ')');
    }
    if(_rawBuilds === 25){
      console.warn('[a-land] the sky dome material keeps changing identity — the un-grade clone ' +
                   'has been rebuilt 25 times, which means a shader recompile per capture. ' +
                   'Expect stutter and flicker at the capture rate.');
    }
    return clone;
  }

  //True when the last capture went through the un-graded clone. Read by the calibration rig:
  //the environment's absolute level only means anything if this is true.
  var _ungraded = false;

  //The measured magnitude correction, and when it was last measured.
  var _envScale = null;      //[r,g,b], or null until a measurement lands
  var _measuredAt = 0; _altSmooth = null;
  var _faceBuf = null;       //six Float32Arrays, reused
  var _capturedE = null;     //the last raw integral, for the rig
  var _spWarned = false;
  var _watch = false, _watchPrev = null, _watchEps = 0.15, _watchLog = [];
  var _altSmooth = null, _altAt = 0;   //see _skyAltitude(): the sun's altitude, de-staircased

  //--- the CAPTURE path ---------------------------------------------------------------------

  //a-starry-sky's atmosphere, if this page has one and it has finished loading.
  //
  //Deliberately defensive at every hop. The dome is added to the scene only after the asset
  //manager and the WASM worker come up (AtmosphereRenderer.js:170), so a page that HAS
  //a-starry-sky still answers null for the first seconds — which is why update() re-asks every
  //call instead of resolving this once. Reaching through the sky director like this is a
  //reach into a sibling's internals; it is contained to this one function so that when
  //a-starry-sky grows a real "give me your dome" API, only this changes.
  function _findStarrySky(){
    var S = (typeof window !== 'undefined') && window.StarrySky;
    var dir = S && S.skyDirectorRef;
    var r = dir && dir.renderers;
    var atmo = r && r.atmosphereRenderer;
    var mesh = atmo && atmo.skyMesh;
    return (mesh && mesh.parent) ? mesh : null;    //parent === it is actually in the scene
  }

  //DO NOT STAND a-starry-sky's HEMISPHERE LIGHTS DOWN. This is the second time that idea has
  //been built here and reverted, so the reasoning is kept rather than the code.
  //
  //THE ARGUMENT FOR IT, AND WHY IT DOES NOT HOLD. Those three hemispheres ARE that library's
  //SH sky probe (LightingManager.js:120-135), and a captured dome carries the same diffuse
  //half — so with both live a surface gets the sky twice. That double-count is real and was
  //measured at 1.1155x. But it was measured on the CALIBRATION RIG'S CARDS, which are plain
  //THREE.MeshStandardMaterials (green-field-test/exposure-cal.js:256). a-land's own surfaces
  //already drop the analytic sky the moment an environment exists:
  //    terrain  — `analyticSky` zeroes ambientLightColor and the hemi loop (terrain.frag)
  //    objects  — ObjectMaterial zeroes `irradiance` under USE_ENVMAP
  //Both are gated on exactly the condition that would gate the stand-down, so switching the
  //hemispheres off buys a-land nothing it does not already have.
  //
  //THE ARGUMENT AGAINST IT. a-water reads those three light OBJECTS directly —
  //a-water/src/js/ocean-system/components/ocean-grid.js:563-575 reaches through
  //skyDirector.lightingManager for xAxisHemisphericalLight/y/z and multiplies colour by
  //intensity to build its sky ambient. Zeroing them turns the ocean's ambient off, and a-water
  //tone-maps with its OWN frozen ACES (ocean-grid.js:892 is a raw ShaderMaterial), so
  //renderer.toneMappingExposure cannot compensate. The sea goes black and nothing errors.
  //
  //Same for the sun: do not write a-starry-sky's sourceLight.intensity either. a-water reads
  //it at ocean-grid.js:2123 and :3407 behind that same frozen curve. a-land carries its own
  //lux in its own uniforms instead (u_sunLuxOn / u_sunLuxRGB) precisely so that nothing this
  //library does is visible to a sibling that shares the light.

  //--- what the capture is actually worth, and what it should be -----------------------------
  //
  //The captured dome is a faithful description of the sky's DISTRIBUTION — where the light comes
  //from, what colour it is at each bearing, how the gradient runs — and a worthless description
  //of its MAGNITUDE, because that half is downstream of whatever grading the sky library chose
  //for its own appearance. Make the sunset prettier and you change how much light the ground
  //receives, which is not a relationship anybody wants.
  //
  //So: take the distribution from the capture and the magnitude from SkyPhotometry. Integrate
  //what the capture actually delivers on an up-facing normal, ask the model what the atmosphere
  //is really delivering, and hand the ratio to both shading paths.
  //
  //PER CHANNEL. The Y-weighted scalar will not do — it cannot be un-weighted downstream, and
  //scaling by luma instead of by channel shifts hue by about 28% on R/G for a clear noon sky.

  //Cube-face direction table and the row-order convention, ported verbatim from
  //green-field-test/exposure-cal.js:558-570 together with the reason it is written this way:
  //
  //  readRenderTargetPixels hands back a cube face in the SAME row order the (u,v)
  //  parameterisation below expects, so buffer row y pairs with v = 2(y+0.5)/N - 1 directly.
  //
  //  This originally flipped, indexing (N-1-y). The face-centre check could not see it —
  //  centres are flip-invariant — and neither could the solid-angle sum, which came to 6.2836
  //  against 2PI with the bug fully live, because the flip permutes WHICH texels are summed
  //  without changing HOW MANY. What it did do was pair every side face's below-horizon half
  //  with a POSITIVE cosine weight. That band is the brightest thing in the cube: the nadir face
  //  measured 1.589 against a zenith of 0.213, so folding it into the upper hemisphere inflated
  //  the integral to 2.111 and produced a spurious 2.41x "sky under-report" that three separate
  //  A-Starry-Sky theories were then invented to explain.
  //
  //Do not re-derive this. The regression test for it is in sky-environment.test.js: a cube whose
  //texel value IS dir.y must integrate to 2*PI/3, which a flip breaks while leaving both the
  //solid-angle sum and a uniform-cube integral perfectly intact.
  var FACE_AXES = [
    function(u, v){ return [ 1, -v, -u]; }, function(u, v){ return [-1, -v,  u]; },
    function(u, v){ return [ u,  1,  v]; }, function(u, v){ return [ u, -1, -v]; },
    function(u, v){ return [ u, -v,  1]; }, function(u, v){ return [-u, -v, -1]; }
  ];

  //Cosine-weighted irradiance on an up-facing normal, from six RGBA face buffers.
  //Pure: no THREE, no GPU. Returns [r, g, b] in whatever units the buffers carry.
  function _cubeIrradiance(faces, n){
    var E = [0, 0, 0];
    for(var f = 0; f < 6; f++){
      var buf = faces[f], ax = FACE_AXES[f];
      if(!buf) continue;
      for(var y = 0; y < n; y++){
        for(var x = 0; x < n; x++){
          var u = (2 * (x + 0.5) / n) - 1;
          var v = (2 * (y + 0.5) / n) - 1;
          var d = ax(u, v);
          var len = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
          var ny = d[1] / len;
          if(ny <= 0) continue;                                   //lower hemisphere
          var dOmega = (4.0 / (n * n)) * Math.pow(1 + u * u + v * v, -1.5);
          var w = ny * dOmega;
          var o = (y * n + x) * 4;
          E[0] += buf[o] * w; E[1] += buf[o + 1] * w; E[2] += buf[o + 2] * w;
        }
      }
    }
    return E;
  }

  //The ratio, with its guards. Pure, so the guards are testable without a sky.
  //  captured — [r,g,b] the integral above returned
  //  target   — [r,g,b] lux the model says the sky delivers on an up normal
  //  prev     — the last accepted ratio, or null
  //Returns the new ratio, or `prev` (possibly null) when the measurement cannot be trusted.
  function _rescaleRatio(captured, target, prev){
    if(!captured || !target) return prev;
    var r = [0, 0, 0], i;
    for(i = 0; i < 3; i++){
      var c = captured[i], t = target[i];
      //A dome that integrates to nothing is a dome that has not rendered yet. At night the
      //capture is genuinely tiny but never zero, and dividing by a zero would produce a ratio
      //of 1e12 that then multiplies whatever noise is in the darkest texels.
      if(!isFinite(c) || !isFinite(t) || c <= 1e-9 || t < 0) return prev;
      r[i] = t / c;
      if(!isFinite(r[i]) || r[i] <= 0) return prev;
    }

    //ONE CHANNEL MUST NOT TINT THE WORLD. A per-channel ratio is the whole point, but a channel
    //that has gone off on its own is a measurement failure, not a colour, so hold each within a
    //factor of four of the middle one.
    //
    //THE MEDIAN, NOT THE LUMINANCE. Luminance is the obvious centre and it is the wrong one
    //here, because it is a mean and a mean is exactly what a runaway channel captures: with
    //ratios of [1, 1, 1e8] the luminance ratio is 7.2e6, so clamping to a quarter of it drags
    //the two HEALTHY channels up by six orders of magnitude to meet the broken one. The median
    //of those three is 1, which pulls the outlier in and leaves the good pair alone — which is
    //what the guard is for.
    var srt = [r[0], r[1], r[2]].sort(function(a, b){ return a - b; });
    var mid = srt[1];
    if(!(mid > 0) || !isFinite(mid)) return prev;
    for(i = 0; i < 3; i++){
      //8x, not 4x. At dusk the model's sky reddens toward R/B ~1.0 while the dome's own horizon
      //grade moves differently, so a legitimate per-channel spread of several times is normal
      //there. A tight clamp fires on real colour and desaturates the sunset.
      if(r[i] < mid * 0.125) r[i] = mid * 0.125;
      if(r[i] > mid * 8.0)   r[i] = mid * 8.0;
    }

    //A LIGHT log-space damp, and light on purpose. The measurement is an integral over ~24,000
    //texels, so it is not noisy and does not need averaging; what damping buys is protection from
    //one bad readback, nothing more. Heavier smoothing actively HURTS now that the measurement
    //runs in lockstep with the capture, because every bit of lag re-introduces the mismatch
    //between the scale and the dome it is correcting that caused the sunset pulse.
    //
    //LOG rather than linear because the ratio spans orders of magnitude: a linear average of 1e4
    //and 1e2 is 5e3, i.e. it barely moves off the larger one.
    if(prev){
      for(i = 0; i < 3; i++){
        if(!(prev[i] > 0) || !isFinite(prev[i])) continue;
        r[i] = Math.exp(Math.log(prev[i]) + 0.75 * (Math.log(r[i]) - Math.log(prev[i])));
      }
    }
    return r;
  }

  //Render the sky source into a cubemap. Returns the cube texture, or null if we cannot.
  function _capture(renderer, scene){
    if(!THREE.WebGLCubeRenderTarget || !THREE.CubeCamera) return null;

    if(!_cubeRT){
      //Float, not byte: the sky is HDR (once the display grade is bypassed the dome carries
      //raw radiance, and the horizon band is orders of magnitude above the zenith), and
      //clamping it to [0,1] before the PMREM would throw away exactly the energy that makes a
      //reflection read as a reflection.
      //
      //FULL float rather than half, because these faces are READ BACK to measure the capture's
      //own irradiance (_measure below). readRenderTargetPixels on a half-float target hands
      //back raw Uint16 bit patterns that would then have to be decoded by hand; at 64^2 x 6
      //the extra memory is under a megabyte and not worth a half-float decoder to save.
      _cubeRT = new THREE.WebGLCubeRenderTarget(CUBE, {
        type: THREE.FloatType, format: THREE.RGBAFormat,
        generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
      });
      //near/far must bracket the dome: a-starry-sky's is an IcosahedronGeometry of radius
      //5000 parked at the camera, so anything tighter than this clips the sky itself.
      _cubeCam = new THREE.CubeCamera(1, 20000, _cubeRT);
      //Layers do NOT propagate from a CubeCamera to the six cameras it wraps — three builds
      //them as children and renders each directly, so setting _cubeCam.layers alone would
      //silently capture the entire scene. Set all six.
      for(var i = 0; i < _cubeCam.children.length; i++) _cubeCam.children[i].layers.set(SKY_LAYER);
    }

    //The dome is re-parked on the camera every tick, so capture from where it actually is.
    //Inside a 5000-unit sphere the offset barely changes any direction, but centring on the
    //dome keeps the six faces symmetric.
    _skySrc.getWorldPosition(_cubeCam.position);

    //Two things must not be live during the capture. The environment, because we are about to
    //replace the very texture a material would sample and there is no reason to read it while
    //rendering its own replacement. The background, because it would paint the flat editor sky
    //colour over faces the dome does not fill and quietly become the "reflection".
    //...and a third: the dome's own display grade. See _rawSkyMaterial() — we render the sky
    //through a clone of its material with the sRGB encode and the ACES curve taken out, so what
    //lands in the cubemap is radiance rather than a picture of radiance.
    var env = scene.environment, bg = scene.background;
    var graded = _skySrc.material || null;
    var raw = _rawSkyMaterial(graded);
    scene.environment = null; scene.background = null;
    if(raw) _skySrc.material = raw;
    try { _cubeCam.update(renderer, scene); }
    finally {
      //Hand the dome its own material back before anything else can draw it. In a finally,
      //because a throw here would otherwise leave the player looking at an un-tone-mapped sky.
      if(raw) _skySrc.material = graded;
      scene.environment = env; scene.background = bg;
    }
    _ungraded = !!raw;

    return _cubeRT.texture;
  }

  //Has the sun moved or recoloured enough to be worth a rebuild?
  function _changed(sun){
    if(!_last) return true;
    if(Math.abs(sun.altitude - _last.alt) > MOVE_EPS) return true;
    //Azimuth wraps; compare the short way round. Scaled by cos(altitude) because azimuth
    //stops meaning anything as the sun approaches the zenith.
    var dz = Math.abs(sun.azimuth - _last.az) % (Math.PI * 2);
    if(dz > Math.PI) dz = Math.PI * 2 - dz;
    if(dz * Math.cos(sun.altitude) > MOVE_EPS) return true;
    var c = sun.bg || {}, l = _last.bg;
    if(Math.abs(_v(c, 'r') - l[0]) + Math.abs(_v(c, 'g') - l[1]) + Math.abs(_v(c, 'b') - l[2]) > COLOR_EPS) return true;
    return false;
  }

  //Build the equirect radiance image for a sun state.
  //
  //Layout must match three's equirectUv(), which fromEquirectangular() uses to project:
  //  u = atan2(dir.z, dir.x)/2PI + 0.5,  v = asin(dir.y)/PI + 0.5
  //so v = 0 is straight DOWN and v = 1 is straight UP. DataTexture does not flip Y, so row
  //0 is the ground and the last row is the zenith.
  //
  //UNITS. Everything here is RADIANCE, because that is what a reflection samples, while the
  //sun state carries IRRADIANCE (what the lights are configured with). For a uniform
  //hemisphere the two differ by PI — irradiance = PI * radiance — so the sky is divided by
  //PI on the way in. Getting this wrong is invisible on a rough surface and glaring on a
  //smooth one, which is the worst way for a bug to present.
  function _equirect(sun, groundAlbedo){
    var data = new Float32Array(W * H * 4);
    var sky = sun.ambient || sun.sky || {r: 0.5, g: 0.6, b: 0.8};
    var bg  = sun.bg || sky;
    var amp = (typeof sun.ambientIntensity === 'number' ? sun.ambientIntensity : 1) / Math.PI;

    var zen = [_v(sky, 'r') * amp, _v(sky, 'g') * amp, _v(sky, 'b') * amp];
    var hor = [_v(bg, 'r') * amp, _v(bg, 'g') * amp, _v(bg, 'b') * amp];

    //The ground half of the dome. A reflective surface tilted below horizontal sees earth,
    //not sky, and filling it with sky colour is what makes synthesised environments read as
    //"floating in a void". Sunlit ground at albedo a re-radiates E*a/PI.
    var d = sun.direction || {x: 0, y: 1, z: 0};
    var sunUp = Math.max(0, _v(d, 'y'));
    var sc = sun.color || {r: 1, g: 1, b: 1};
    var si = (typeof sun.intensity === 'number' ? sun.intensity : 0);
    var gnd = [
      (hor[0] * 0.35 + _v(sc, 'r') * si * sunUp / Math.PI) * groundAlbedo[0],
      (hor[1] * 0.35 + _v(sc, 'g') * si * sunUp / Math.PI) * groundAlbedo[1],
      (hor[2] * 0.35 + _v(sc, 'b') * si * sunUp / Math.PI) * groundAlbedo[2]
    ];

    //The sun itself, as a soft glow rather than a true 0.27-degree disc. At this resolution
    //a real disc would land inside a single texel and alias into a flickering square as the
    //sun crosses texel boundaries; the glow carries the same energy where it matters, and
    //PMREM blurs it to the same thing for any roughness a landscape actually has.
    var GLOW = 64;                       //cosine exponent: tight enough to read as "the sun"
    var glowAmp = si * 4.0 / Math.PI;    //bright enough to be the highlight, not a hot pixel

    for(var iy = 0; iy < H; iy++){
      var v = (iy + 0.5) / H;
      var y = Math.sin((v - 0.5) * Math.PI);
      var r = Math.sqrt(Math.max(0, 1 - y * y));
      for(var ix = 0; ix < W; ix++){
        var u = (ix + 0.5) / W;
        var phi = (u - 0.5) * Math.PI * 2;
        var dx = r * Math.cos(phi), dz = r * Math.sin(phi);
        var o = (iy * W + ix) * 4, c0, c1, c2;

        if(y >= 0){
          //sqrt puts more of the gradient near the horizon, where the atmosphere actually
          //puts it — a linear ramp reads as a flat wash.
          var t = Math.sqrt(y);
          c0 = hor[0] + (zen[0] - hor[0]) * t;
          c1 = hor[1] + (zen[1] - hor[1]) * t;
          c2 = hor[2] + (zen[2] - hor[2]) * t;
        } else {
          //Soften the last few degrees into the horizon so the seam is not a hard line in
          //a mirror.
          var g = Math.min(1, -y * 6);
          c0 = hor[0] + (gnd[0] - hor[0]) * g;
          c1 = hor[1] + (gnd[1] - hor[1]) * g;
          c2 = hor[2] + (gnd[2] - hor[2]) * g;
        }

        var dot = dx * _v(d, 'x') + y * _v(d, 'y') + dz * _v(d, 'z');
        if(dot > 0 && si > 0){
          var k = Math.pow(dot, GLOW) * glowAmp;
          c0 += _v(sc, 'r') * k; c1 += _v(sc, 'g') * k; c2 += _v(sc, 'b') * k;
        }

        data[o] = c0; data[o + 1] = c1; data[o + 2] = c2; data[o + 3] = 1;
      }
    }
    return data;
  }

  //Read the six faces back off _cubeRT. Returns the array of Float32Arrays, or null.
  //
  //THIS STALLS THE PIPELINE, which is why _maybeRescale throttles it hard. It is a synchronous
  //readback of 6 x 64^2 x RGBA floats, and land-terrain forces a rebuild at 4 Hz while capturing
  //— paying this on every one of those would be a stutter you could feel.
  function _readCube(renderer){
    if(!renderer || typeof renderer.readRenderTargetPixels !== 'function' || !_cubeRT) return null;
    if(!_faceBuf){
      _faceBuf = [];
      for(var i = 0; i < 6; i++) _faceBuf.push(new Float32Array(CUBE * CUBE * 4));
    }
    try {
      for(var f = 0; f < 6; f++) renderer.readRenderTargetPixels(_cubeRT, 0, 0, CUBE, CUBE, _faceBuf[f], f);
    } catch(e){
      //A driver that refuses a float readback is a real possibility, and the consequence of
      //guessing instead would be a world at the wrong brightness with no clue why.
      console.warn('[a-land] could not read the sky capture back to measure it (' + e.message +
                   ') — the environment will keep its previous magnitude correction.');
      return null;
    }
    return _faceBuf;
  }

  //Measure the capture, ask the model what it should have been, push the ratio to both shading
  //paths. Throttled: this is a calibration constant, not a per-frame quantity — it tracks how
  //the sky library's grading relates to physical illuminance, which changes on the timescale the
  //sun moves, not the timescale we rebuild.
  //MEASURE IN LOCKSTEP WITH THE CAPTURE. Not on a timer.
  //
  //Two wrong answers were tried here and both are worth keeping, because each looks right.
  //
  //WRONG #1 — throttle the measurement to 1 Hz while the capture rebuilds at 4 Hz. The readback
  //stalls the pipeline, so spending it less often is tempting. But the scale is then matched to a
  //dome up to a second old, and at sunset the sky moves fast enough for that to matter: the
  //error grows for a second and snaps back when the next measurement lands. That is a PULSE at
  //exactly the measurement cadence, and it is what "the scene pulses right at sunset" was.
  //The ratio and the capture it corrects have to come from the same instant, so they do.
  //
  //WRONG #2 — measure only in daylight and freeze the value, on the reasoning that envScale is a
  //unit conversion ("how many lux is one dome-unit worth") and a unit conversion has no business
  //changing with the time of day. That reasoning is sound and its PREMISE IS FALSE: it holds only
  //if the dome is linear across the whole day/night range, and a-starry-sky's is not — its stars
  //carry their own `starsExposure` off the sky-magnitude LUT, so the dome stops dimming long
  //before the real illuminance does. Measured: a daylight envScale of ~14,500 lux/unit applied to
  //a night dome that has only dimmed ~50x reports 264 lux of sky where the atmosphere delivers
  //0.0019 — five orders of magnitude over, which at the night exposure is 550 scene-linear, i.e.
  //a WHITE GROUND AT MIDNIGHT.
  //
  //That non-linearity is precisely what the rescale exists to absorb, and it can only absorb it
  //by tracking. So: every rebuild, no freeze.

  //SkyPhotometry IS A CLEAR SKY. The capture is not: it is the real dome, clouds and all. Matched
  //per channel to the clear model, an overcast capture was scaled straight back to clear-sky blue
  //and clear-sky level -- the blue sheen on everything under a grey sky. So the target takes the
  //clouds too: a-starry-sky publishes the ratio of its mean sky light with the clouds to without
  //(StarrySky.worldLighting.cloudSkyTint, per channel, 1 with no clouds), which is exactly what
  //turns the model's clear sky into the one in the capture.
  function _cloudyTarget(target){
    var S = (typeof window !== 'undefined') && window.StarrySky;
    var tint = S && S.worldLighting && S.worldLighting.cloudSkyTint;
    if(!target || !tint || tint.length < 3) return target;
    return [target[0] * tint[0], target[1] * tint[1], target[2] * tint[2]];
  }

  //THE SAME READ, WITHOUT THE STALL. renderer.readRenderTargetPixels is synchronous, and on a
  //float target three r173 also asks gl.getParameter(IMPLEMENTATION_COLOR_READ_TYPE) before
  //reading — a round trip to the GPU process that waits out every queued pass, its "async"
  //twin included. Measured on greenfield at 4K: 55% of the main thread, frames of 200+ ms.
  //
  //readPixels into a PIXEL_PACK buffer is a queued copy, a fence says when it has landed, and
  //getBufferSubData after that is a memcpy. So: kick the copy, poll the fence off the frame,
  //hand the faces to `done` a frame or two later. The faces describe the capture they were
  //copied from, which is the one the PMREM was built from, so the measurement is unchanged —
  //only its arrival moves. Returns false when it cannot (WebGL1, no fences, a read already in
  //flight), and the caller takes the synchronous path above.
  var _pbo = null, _pboSync = null, _faceAll = null;
  function _readCubeAsync(renderer, done){
    var gl = renderer && renderer.getContext && renderer.getContext();
    if(!gl || typeof gl.fenceSync !== 'function' || !_cubeRT || !renderer.setRenderTarget) return false;
    if(_pboSync) return true;                      //one in flight already: this capture waits its turn
    var bytes = CUBE * CUBE * 4 * 4;
    //ONE backing array, the faces as views into it, read with ONE getBufferSubData. Chrome
    //serves the first read after a signalled fence from a shadow copy and the next one with a
    //full GPU round trip — measured: face 0 in 0 ms, face 1 in 220 ms. Six reads were five
    //stalls.
    if(!_faceAll){
      _faceAll = new Float32Array(CUBE * CUBE * 4 * 6);
      _faceBuf = [];
      for(var i = 0; i < 6; i++) _faceBuf.push(_faceAll.subarray(i * CUBE * CUBE * 4, (i + 1) * CUBE * CUBE * 4));
    }
    if(!_pbo){
      _pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, _pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes * 6, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    var prev = renderer.getRenderTarget(), prevFace = renderer.getActiveCubeFace(),
        prevMip = renderer.getActiveMipmapLevel();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, _pbo);
    for(var f = 0; f < 6; f++){
      renderer.setRenderTarget(_cubeRT, f);
      gl.readPixels(0, 0, CUBE, CUBE, gl.RGBA, gl.FLOAT, f * bytes);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    renderer.setRenderTarget(prev, prevFace, prevMip);
    var sync = _pboSync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    var pbo = _pbo;
    (function poll(){
      if(_pboSync !== sync) return;               //reset() threw this read away
      var st = gl.clientWaitSync(sync, 0, 0);
      if(st === gl.TIMEOUT_EXPIRED){ setTimeout(poll, 4); return; }
      gl.deleteSync(sync); _pboSync = null;
      if(st === gl.WAIT_FAILED || !_faceAll) return;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, _faceAll);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      done(_faceBuf);
    })();
    return true;
  }

  function _maybeRescale(renderer, sun){
    var SP = ALand.runtime.SkyPhotometry;
    if(!SP){
      if(!_spWarned){
        _spWarned = true;
        console.warn('[a-land] SkyPhotometry is not loaded — the captured sky keeps whatever ' +
                     'absolute level its own grading gave it.');
      }
      return;
    }
    //Only meaningful on top of an un-graded capture. Rescaling a display-referred image makes
    //its INTEGRAL right and leaves its distribution wrong, which is worse than leaving it alone
    //because it looks calibrated.
    if(!_ungraded) return;

    //The sun's altitude: from our own state when we have it, otherwise from the sky's own clock,
    //because a captured scene runs on a-starry-sky's time and not on ours.
    var alt = (sun && typeof sun.altitude === 'number') ? sun.altitude : _skyAltitude();
    if(alt === null) return;                       //the sky cannot say yet; keep the old ratio

    if(_readCubeAsync(renderer, function(faces){ _applyRescale(faces, alt); })) return;
    var faces = _readCube(renderer);
    if(!faces) return;
    _applyRescale(faces, alt);
  }

  function _applyRescale(faces, alt){
    var SP = ALand.runtime.SkyPhotometry;
    if(!SP || !_ungraded) return;
    _measuredAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    var E = _cubeIrradiance(faces, CUBE);
    _capturedE = E;

    var mn = _skyMoon();
    var b = SP.evaluate({sunAltitude: alt, moonAltitude: mn ? mn.altitude : -1,
                        moonPhase: mn ? mn.phase : Math.PI});

    var next = _rescaleRatio(E, _cloudyTarget(b.skyLuxRGB), _envScale);
    if(!next) return;
    _envScale = next;

    if(_watch){
      var yNow = 0.2126 * _envScale[0] + 0.7152 * _envScale[1] + 0.0722 * _envScale[2];
      var cY = 0.2126 * E[0] + 0.7152 * E[1] + 0.0722 * E[2];
      var dScale = 0, dCap = 0, dEv = 0;
      if(_watchPrev){
        dScale = Math.log(yNow / _watchPrev.scale) / Math.LN2;
        dCap = Math.log(Math.max(cY, 1e-12) / Math.max(_watchPrev.cap, 1e-12)) / Math.LN2;
        dEv = b.ev100 - _watchPrev.ev;
        if(Math.abs(dScale) > _watchEps || Math.abs(dCap) > _watchEps || Math.abs(dEv) > _watchEps){
          console.log('[a-land sky watch] alt ' + (alt * 180 / Math.PI).toFixed(2) + 'deg  ' +
            'dEnvScale ' + dScale.toFixed(3) + '  dCapture ' + dCap.toFixed(3) +
            '  dEV ' + dEv.toFixed(3) + '  (stops)');
        }
      }
      //SIGNED deltas in the log, not absolute. The whole question is whether these REVERSE, and
      //an absolute value destroys exactly the information that answers it.
      _watchLog.push({
        altDeg: +(alt * 180 / Math.PI).toFixed(3),
        capturedY: +cY.toPrecision(4),
        envScaleY: +yNow.toPrecision(4),
        skyLuxY: +(0.2126 * b.skyLuxRGB[0] + 0.7152 * b.skyLuxRGB[1] + 0.0722 * b.skyLuxRGB[2]).toPrecision(4),
        ev100: +b.ev100.toFixed(3),
        dEnvScale: +dScale.toFixed(3), dCapture: +dCap.toFixed(3), dEV: +dEv.toFixed(3)
      });
      if(_watchLog.length > 240) _watchLog.shift();
      _watchPrev = {scale: yNow, cap: cY, ev: b.ev100};
    }

    if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.setEnvScale){
      ALand.runtime.TerrainMaterial.setEnvScale(_envScale);
    }
    if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setEnvScale){
      ALand.runtime.ObjectMaterial.setEnvScale(_envScale);
    }
  }

  //Sun altitude straight off a-starry-sky, for scenes whose sky runs on its own clock.
  //Returns null when the sky cannot answer — the caller must NOT substitute a zero, because
  //altitude 0 is a real value (sunset) and would quietly meter the world for dusk.
  //
  //⚠ CALLING THIS TOO EARLY THROWS, and not with a message that points anywhere useful.
  //StarrySky.js installs PLACEHOLDER methods at load:
  //
  //    Methods: { getSunPosition: () => new Vector3, getMoonPosition: () => new Vector3, ... }
  //
  //— a bare `Vector3`, not `THREE.Vector3`. That is a defect in the shipped v1.2.0 build and it
  //is not ours to fix, but it means the stub does not return a useless value, it RAISES
  //`ReferenceError: Vector3 is not defined`. SunRenderer.js overwrites the stub with the real
  //accessor only once the asset manager and the WASM worker are up, which is many frames after
  //page load — the same window _findStarrySky() exists to survive.
  //
  //So `typeof M.getSunPosition === 'function'` is NOT a readiness test here: the stub is a
  //function too. The throw itself is the only honest signal, which is why this is a try/catch
  //rather than a version probe. Treat any failure as "the sky cannot tell us yet" and let the
  //caller stand down until it can.
  function _skyAltitude(raw, nowMs){
    var S = (typeof window !== 'undefined') && window.StarrySky;
    var M = S && S.Methods;
    if(!M || typeof M.getSunPosition !== 'function') return null;
    var p;
    try { p = M.getSunPosition(); }
    catch(e){ return null; }                       //the pre-init stub; see above
    if(!p || typeof p.y !== 'number' || !isFinite(p.y)) return null;
    //The real accessor hands back a unit vector. A zero-length one is the stub's `new Vector3`
    //having succeeded on some other build — same "not ready", different symptom.
    var len2 = (p.x || 0) * (p.x || 0) + p.y * p.y + (p.z || 0) * (p.z || 0);
    if(!(len2 > 0.25)) return null;
    var a = Math.asin(Math.max(-1, Math.min(1, p.y)));
    if(raw) return a;                              //unsmoothed, for diagnostics and tests

    //SMOOTH IT, AND THE REASON IS ALL IN THE DERIVATIVE.
    //
    //a-starry-sky publishes its sky state on its OWN schedule — a worker feeds SkyDirector,
    //which interpolates between updates — so `skyState.sun.position` read once per frame is a
    //staircase, not a ramp. At noon nobody could see that: a 0.25 degree step of altitude moves
    //the beam by 0.009 stops. Near the horizon the same step is 1.65 STOPS, because air mass is
    //exploding and transmittance is exponential in it. So the identical staircase is invisible
    //all day and reads as the whole scene juddering at sunset — the sun, the ground, and every
    //object lit by them together, since they all hang off this one number.
    //
    //Smoothed HERE rather than in each consumer on purpose: land-terrain's sun lux and exposure
    //and SkyEnvironment's rescale target all derive from this altitude, and if they smoothed
    //separately they would disagree about what time it is — which is worse than the judder,
    //because then the sky's magnitude and the ground's stop matching.
    //
    //Time-based, not per-frame, so the behaviour does not change with frame rate. Snap on the
    //first valid reading so a page does not ramp up from the horizon at load.
    //`nowMs` is a TEST SEAM. The smoothing is deliberately time-based rather than per-call, so
    //it behaves the same at 30 fps and 144 fps — which also means a tight loop advances no time
    //and converges on nothing. A test that wants to watch it settle has to supply the clock.
    var now = (typeof nowMs === 'number') ? nowMs
      : ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    if(_altSmooth === null){ _altSmooth = a; _altAt = now; return a; }
    var dt = Math.max(0, Math.min(1000, now - _altAt));
    _altAt = now;
    //TAU 250 ms: long enough to bridge a sky that republishes at ~10 Hz, short enough that the
    //sun is never visibly behind where it is drawn.
    var k = 1 - Math.exp(-dt / 250);
    _altSmooth += (a - _altSmooth) * k;
    return _altSmooth;
  }

  //The moon, from the sky's own clock: {altitude, phase} in radians, phase 0 = full, PI = new.
  //Null when the sky cannot answer.
  //
  //⚠ SAME THROWING STUB AS THE SUN. StarrySky.js's placeholder `getMoonPosition: () => new
  //Vector3` has the identical bare-Vector3 defect, so this needs the identical try/catch. See
  //_skyAltitude().
  //
  //WHY THE PHASE MATTERS AND CANNOT BE SKIPPED. The lunar phase law is brutally non-linear — a
  //first-quarter moon delivers about 9% of a full one, not the 50% its lit fraction suggests.
  //Getting it from the two published position vectors costs one dot product: the phase angle is
  //the Sun-Moon-Earth angle, PI - acos(dot(sunDir, moonDir)) for an observer between them.
  function _skyMoon(){
    var S = (typeof window !== 'undefined') && window.StarrySky;
    var M = S && S.Methods;
    if(!M || typeof M.getMoonPosition !== 'function' || typeof M.getSunPosition !== 'function') return null;
    var mp, sp;
    try { mp = M.getMoonPosition(); sp = M.getSunPosition(); }
    catch(e){ return null; }                       //the pre-init stubs
    if(!mp || !sp || typeof mp.y !== 'number' || typeof sp.y !== 'number') return null;
    if(!isFinite(mp.y) || !isFinite(sp.y)) return null;

    function unit(v){
      var L = Math.sqrt((v.x || 0) * (v.x || 0) + v.y * v.y + (v.z || 0) * (v.z || 0));
      return (L > 0.5) ? [(v.x || 0) / L, v.y / L, (v.z || 0) / L] : null;
    }
    var m = unit(mp), u = unit(sp);
    if(!m || !u) return null;                      //zero-length: the stub, or not ticked yet

    var d = Math.max(-1, Math.min(1, m[0] * u[0] + m[1] * u[1] + m[2] * u[2]));
    return {altitude: Math.asin(Math.max(-1, Math.min(1, m[1]))), phase: Math.PI - Math.acos(d)};
  }

  ALand.runtime.SkyEnvironment = {

    //Tunables, exposed so a test or a panel can reach them without reaching into the closure.
    MOVE_EPS: MOVE_EPS,
    COLOR_EPS: COLOR_EPS,

    //Register the Object3D whose subtree IS the sky, so update() CAPTURES it instead of
    //synthesising a gradient. Pass null to go back to synthesis.
    //
    //The object is moved onto SKY_LAYER with enable(), not set(): it must stay on layer 0 so
    //the main camera still draws the sky the player actually looks at. All this does is make
    //it additionally visible to the capture camera, which sees nothing else.
    setSkySource: function(obj){
      if(_skySrc && _skySrc.traverse){
        _skySrc.traverse(function(o){ o.layers.disable(SKY_LAYER); });
      }
      _skySrc = obj || null;
      if(_skySrc && _skySrc.traverse){
        _skySrc.traverse(function(o){ o.layers.enable(SKY_LAYER); });
      }
      _forced = true;              //the source changed; the old environment is now wrong
      return !!_skySrc;
    },

    //Force the next update() to rebuild regardless of the throttle. A captured sky runs on
    //ITS OWN clock (a-starry-sky has its own time, weather and moon phase), so a caller that
    //knows the sky changed can say so rather than waiting for our sun signature to move.
    invalidate: function(){ _forced = true; },

    //True when update() is capturing a real dome rather than synthesising one.
    isCapturing: function(){ return !!_skySrc; },

    //Rebuild scene.environment if anything has moved far enough to matter. Safe and cheap to
    //call every frame — the throttle is the point. Returns true when a rebuild happened.
    //
    //Two sources, one output. If a sky source is registered (or a-starry-sky's dome can be
    //found), the dome is RENDERED into a cubemap; otherwise a gradient is SYNTHESISED from
    //`sun`. Both feed the same PMREM and land on the same uniforms, and — this is the part
    //that has to stay true — both produce the SAME atlas size, because fromCubemap sizes
    //itself from the cube face while fromEquirectangular uses width/4. That is why W is
    //4*CUBE. If they ever disagree, the terrain's baked-in CubeUV defines are wrong and
    //TerrainMaterial.setEnvironment will refuse the texture.
    update: function(renderer, scene, sun){
      if(!renderer || !scene || typeof THREE === 'undefined') return false;
      if(!THREE.PMREMGenerator) return false;

      //Re-ask every call rather than resolving once: a-starry-sky adds its dome to the scene
      //only after its assets and WASM worker are up, which is many frames after page load.
      if(!_skySrc){
        var found = _findStarrySky();
        if(found) this.setSkySource(found);
      }

      //A captured sky has no `sun` to throttle on and may have changed for reasons our sun
      //state cannot see, so capture leans on invalidate(); synthesis leans on the signature.
      if(!_forced){
        if(!sun) return false;
        if(!_changed(sun)) return false;
      }

      if(!_pmrem){
        _pmrem = new THREE.PMREMGenerator(renderer);
        //Pre-warm the equirect shader so the FIRST rebuild does not stall on a compile in
        //the middle of a slider drag. Guarded: three has been deprecating this and it is a
        //pure optimisation — losing it costs one hitch, calling a removed method costs the
        //whole environment.
        if(typeof _pmrem.compileEquirectangularShader === 'function') _pmrem.compileEquirectangularShader();
      }

      var next = null;
      if(_skySrc){
        var cubeTex = _capture(renderer, scene);
        if(cubeTex) next = _pmrem.fromCubemap(cubeTex);
      }

      if(!next){
        if(!sun) return false;                 //nothing to capture and nothing to synthesise
        var B = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
        var alb = (B && B.DEFAULT_ALBEDO) || [0.34, 0.32, 0.29];

        //Rebuild the source in place when the shape has not changed — one allocation for the
        //life of the scene instead of one per slider tick.
        if(!_src){
          _src = new THREE.DataTexture(_equirect(sun, alb), W, H, THREE.RGBAFormat, THREE.FloatType);
          _src.mapping = THREE.EquirectangularReflectionMapping;
          _src.minFilter = _src.magFilter = THREE.LinearFilter;
          _src.colorSpace = THREE.NoColorSpace;   //radiance, already linear — never sRGB
        } else {
          _src.image.data.set(_equirect(sun, alb));
        }
        _src.needsUpdate = true;
        next = _pmrem.fromEquirectangular(_src);
      }

      //PMREM allocates a NEW render target every call, so the previous one has to go or a
      //slider drag leaks a cubemap per rebuild. Dispose AFTER the new one exists:
      //scene.environment must never point at a freed target, not even between statements.
      if(_rt) _rt.dispose();
      _rt = next;
      _forced = false;
      scene.environment = _rt.texture;

      //Terrain is a raw ShaderMaterial, which the renderer does NOT auto-bind
      //scene.environment to (that courtesy is for materials with an envMap slot). It has to
      //be handed the same texture explicitly.
      if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.setEnvironment){
        ALand.runtime.TerrainMaterial.setEnvironment(_rt.texture);
      }

      //...and now say what it is WORTH. Only for a capture: the synthesised path already builds
      //from the consumer's own sun state and is in whatever units that state is in.
      if(_skySrc) _maybeRescale(renderer, sun);

      //Only meaningful for the synthesised path, and only recorded when there is a sun to
      //record — a capture-driven scene leaves the signature alone so that switching back to
      //synthesis later still sees a stale reading and rebuilds.
      if(sun){
        _last = {
          alt: sun.altitude, az: sun.azimuth,
          bg: [_v(sun.bg, 'r'), _v(sun.bg, 'g'), _v(sun.bg, 'b')]
        };
      }
      return true;
    },

    //Drop everything and detach. Called when a scene is torn down; also the escape hatch if
    //someone wants the old look back.
    //
    //The sky SOURCE is not ours to dispose — it is a-starry-sky's mesh, still in the scene and
    //still being rendered for the player. We only take our layer flag back off it.
    dispose: function(scene){
      if(scene) scene.environment = null;
      if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.setEnvironment){
        ALand.runtime.TerrainMaterial.setEnvironment(null);
      }
      if(_skySrc && _skySrc.traverse){
        _skySrc.traverse(function(o){ o.layers.disable(SKY_LAYER); });
      }
      _skySrc = null;
      for(var uu in _rawByUuid){ if(_rawByUuid[uu] && _rawByUuid[uu].dispose) _rawByUuid[uu].dispose(); }
      _rawByUuid = {}; _rawBuilds = 0;
      _rawWarned = false;
      _ungraded = false;
      _envScale = null; _capturedE = null; _faceBuf = null; _measuredAt = 0; _altSmooth = null;
      _pboSync = null; _faceAll = null;   //an in-flight read lands on nothing (its poll sees the swap and stops)
      if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.setEnvScale){
        ALand.runtime.TerrainMaterial.setEnvScale(null);
      }
      if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setEnvScale){
        ALand.runtime.ObjectMaterial.setEnvScale(null);
      }
      if(_rt){ _rt.dispose(); _rt = null; }
      if(_src){ _src.dispose(); _src = null; }
      if(_cubeRT){ _cubeRT.dispose(); _cubeRT = null; }
      _cubeCam = null;
      if(_pmrem){ _pmrem.dispose(); _pmrem = null; }
      _last = null;
      _forced = false;
    },

    //Did the last capture get underneath the dome's display grade? The environment's absolute
    //level is only meaningful when this is true, so the calibration rig gates on it rather than
    //assuming.
    isUngraded: function(){ return _ungraded; },

    //The magnitude correction currently applied to the captured dome, per channel, and the raw
    //integral it came from. a-land's own answer to a-starry-sky's `unitScale`, and what the
    //calibration rig reads to check the two against each other.
    envScale: function(){ return _envScale ? _envScale.slice() : null; },

    //FLICKER PROBE. `SkyEnvironment.watch(true)` logs a line every time the sky's own numbers
    //move by more than a stop between measurements; watch(false) stops it.
    //
    //It exists because "the scene flickers" has now had three different causes — a stale scale
    //snapping back at 1 Hz, a frozen night calibration, and the exposure curve — and guessing a
    //fourth time is worse than measuring. If this is SILENT while the picture still pulses, the
    //cause is NOT the photometry: look at the CSM cascades (their `rendered` flags), terrain LOD
    //morphing, or the tile stream.
    //  watch(true)            record, and shout when something jumps more than 0.15 stops
    //  watch(true, 0.5)        ...with a different threshold, in stops
    //  watch(false)            stop
    //  watchDump()             the last 240 measurements as a table
    //
    //THRESHOLD MATTERS MORE THAN IT SOUNDS. The first version shouted only past ONE stop, which
    //is well past what the eye reads as steady — so it stayed silent through a sunset that was
    //visibly pulsing and appeared to exonerate the photometry. A slow oscillation never trips a
    //coarse threshold; it has to be seen as a SERIES.
    watch: function(on, thresholdStops){
      _watch = (on !== false);
      _watchEps = (typeof thresholdStops === 'number' && thresholdStops > 0) ? thresholdStops : 0.15;
      if(_watch){ _watchPrev = null; _watchLog = []; }
      return _watch;
    },

    //The recorded series. Oscillation is invisible in single samples and obvious in a column:
    //look for envScaleY or ev going up, down, up on successive rows while altitude falls
    //monotonically. That shape is a lag loop, not the sky.
    watchDump: function(){
      if(!_watchLog.length){ console.warn('[a-land] nothing recorded — watch(true) first'); return []; }
      if(console.table) console.table(_watchLog); else console.log(_watchLog);
      //Count direction changes in envScale. A quantity tracking a setting sun should be
      //monotone; every reversal is a ring.
      var flips = 0, dir = 0;
      for(var i = 1; i < _watchLog.length; i++){
        var d = _watchLog[i].envScaleY - _watchLog[i - 1].envScaleY;
        if(Math.abs(d) < 1e-9) continue;
        var nd = d > 0 ? 1 : -1;
        if(dir && nd !== dir) flips++;
        dir = nd;
      }
      console.log('[a-land] ' + _watchLog.length + ' samples, ' + flips +
                  ' direction changes in envScale' +
                  (flips > _watchLog.length / 8 ? '  <- RINGING' : ''));
      return _watchLog;
    },

    //One line of truth about the sky, for the console. Every field here has been the answer to
    //a "why does it look like that" at least once.
    report: function(){
      var SP = ALand.runtime.SkyPhotometry, r0moon = null;
      var alt = _skyAltitude();
      var mn = _skyMoon();
      var b = (SP && alt !== null) ? SP.evaluate({sunAltitude: alt,
        moonAltitude: mn ? mn.altitude : -1, moonPhase: mn ? mn.phase : Math.PI}) : null;
      r0moon = mn;
      var r = {
        capturing: !!_skySrc,
        moonAltitudeDeg: r0moon ? r0moon.altitude * 180 / Math.PI : null,
        moonPhaseDeg: r0moon ? r0moon.phase * 180 / Math.PI : null,
        ungraded: _ungraded,                     //false => the rescale deliberately stands down
        sunAltitudeDeg: alt === null ? null : alt * 180 / Math.PI,
        capturedIrradiance: _capturedE ? _capturedE.slice() : null,
        envScale: _envScale ? _envScale.slice() : null,
        measuredMsAgo: _measuredAt ? Math.round(((typeof performance !== 'undefined' && performance.now)
          ? performance.now() : Date.now()) - _measuredAt) : null,
        skyLuxRGB: b ? b.skyLuxRGB : null,
        sunLuxRGB: b ? b.sunLuxRGB : null,
        moonLuxRGB: b ? b.moonLuxRGB : null,
        directIsSun: b ? b.directIsSun : null,
        ev100: b ? b.ev100 : null,
        exposure: b ? b.exposure : null
      };
      if(typeof console !== 'undefined') console.log('[a-land sky]', r);
      return r;
    },
    capturedIrradiance: function(){ return _capturedE ? _capturedE.slice() : null; },

    //Test seam: the un-grade, as a pure string transform. Feed it a material-shaped object and
    //check what comes back, with no GPU and no sky.
    _rawSkyMaterial: function(mat){ return _rawSkyMaterial(mat); },
    //The sky's own sun altitude, or null when it cannot answer yet. Public because land-terrain
    //needs the same number and this reach-into-a-sibling — including the stub that THROWS —
    //belongs in one place, not two.
    skyAltitude: _skyAltitude,
    _resetAltitudeSmoothing: function(){ _altSmooth = null; _altAt = 0; },
    skyMoon: _skyMoon,

    _cubeIrradiance: _cubeIrradiance,
    _rescaleRatio: _rescaleRatio,
    _faceAxes: function(){ return FACE_AXES; },
    _gradeLines: function(){ return [GRADE_LINE, DITHER_LINE]; },

    //Test seams: pure, no GPU.
    _equirect: function(sun, albedo){ return _equirect(sun, albedo || [0.34, 0.32, 0.29]); },
    _size: function(){ return [W, H]; },
    _cubeSize: function(){ return CUBE; },
    _skyLayer: function(){ return SKY_LAYER; },
    _findStarrySky: _findStarrySky
  };

})();
