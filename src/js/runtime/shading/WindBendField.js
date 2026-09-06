//WindBendField — the wind's response, baked once per frame for everything standing in it.
//
//WHAT THIS SOLVES, AND WHY IT IS NOT PREMATURE. core/wind-field.js says a plant is a damped
//oscillator, and that its response is stateless because Taylor's frozen turbulence puts the
//plant's past DOWNWIND: "the wind here tau ago" is "the field at here + displacement(tau),
//now". That turns the convolution integral into a handful of samples in space — 16 of them,
//and each one is two noise fields of five octaves, so 640 lattice hashes for one answer.
//
//That answer depends on ONE position: the plant's base. Every vertex of a 294-vertex tuft asks
//the identical question, so evaluating it in the vertex shader computes the same number 294
//times. Measured on a 4090, per-vertex convolution is the only response mode that ever drops a
//frame — it falls to 25 fps at about 75M vertex-invocations while the field route holds 60 —
//and the redundancy is the whole reason.
//
//So bake it. A small field around the camera, one fullscreen pass, and the object shader does
//a single texture fetch at the plant's base. Cost stops scaling with how much vegetation is on
//screen and starts scaling with how much GROUND is near the camera, which is bounded.
//
//WHY BANDS. The eddies that move a plant are the size of the plant — that is the finding the
//whole module turns on — so a field baked for grass is the wrong field for a tree by a factor
//of fifty. The atlas holds four, heights in a geometric series, and a plant reads the two that
//bracket its own and blends. Blending rather than picking is what stops greenfield's 1.4 m and
//1.6 m bushes snapping to different fields and visibly disagreeing with each other.
//
//WHY THE EXTENTS ARE NOT A SETTING. Measured against per-vertex evaluation, the error is 61%
//at 1.4 texels per turbulence length, 16% at 5.6, 11% at 11.2 and 3% at 22.4. Ten is the knee.
//The turbulence length is the plant height, so texel = height/10 — and the extent is then
//resolution x height/10, which puts the bands in the same geometric series as their heights. A
//grass band comes out small and near, a canopy band coarse and vast, and each is about the
//draw distance that class of plant wanted anyway. That agreement is not arranged.
//
//THE PARITY IS EXACT, and that was worth checking rather than assuming. wind.glsl's exact
//integer hash sits behind `#if __VERSION__ >= 300`; three has emitted `#version 300 es` for
//every program since it went WebGL2-only in r163 (the `#define texture2D texture` macros are
//why stock material code still reads like GLSL1), so both this pass and the object shader get
//the exact branch, and both agree with core/wind-field.js on the CPU.

ALand.runtime = ALand.runtime || {};

(function(){

  //Heights in a geometric series, so "which band" is a logarithm rather than a search, and so
  //the blend between neighbours is uniform in the only variable that matters. Ratio 4 from
  //0.3 m spans a blade of grass to a mature canopy in four steps: 0.3, 1.2, 4.8, 19.2.
  //
  //⚠ THE TOP BAND IS A COMPROMISE AND IS LABELLED AS ONE. The resonance diagonal that justifies
  //per-height bands is measured to hold up to about 4 m and no further (see plantForHeight's
  //note in core/wind-field.js): above that a plant's natural frequency has crossed below its
  //field's spectral peak, and a 15 m tree is in fact better driven by the 4.8 m band than by
  //the 19.2 m one. The honest answer for a tall tree is createOscillator() on the CPU — there
  //are only ever tens of them in front of the camera — and nobody has built that consumer yet.
  //Until then the 19.2 m band drives them, which is a mis-shaped forcing rather than none, and
  //still beats the single canopy scale that made everything look dead. Do not "fix" it by
  //retuning BAND_RATIO; the fix is the oscillator.
  var BAND_BASE_H = 0.3;
  var BAND_RATIO  = 4.0;
  var BANDS       = 4;

  //Texels per turbulence length. Ten is the measured knee — see the header.
  var TEXELS_PER_EDDY = 10.0;

  //Speed the band EXTENTS are sized at. The turbulence length is now U/fn (see
  //core/wind-field.js scaleForHeight), so it grows with the wind — but an extent cannot follow
  //it, because changing the ground a band covers would rescale the field mid-flight and pop.
  //Sized at the reference speed instead: exactly ten texels per eddy at 5.5 m/s.
  //
  //⚠ AND THE DEGRADATION IS AT THE CALM END, NOT THE WINDY ONE. This comment said the opposite
  //for a month — "degrading to about four in a 12 m/s gale" — and it is backwards. The texel
  //size is FIXED; L = U/fn GROWS with the wind; so texels per eddy is L/texel, which is
  //10 * U/5.5 exactly, in every band:
  //
  //    U m/s        1.2   2.0   3.0   5.5   8.0    12    20
  //    texels/eddy  2.2   3.6   5.5  10.0  14.5  21.8  36.4
  //
  //A GALE IS THE WELL-RESOLVED CASE. The badly-resolved one is a still morning, where 2 m/s
  //gives 3.6 texels per eddy — which the resolution curve in the header puts at over half the
  //error of not doing the convolution at all. That is the opposite of where anyone would think
  //to look, and it is why the field can feel vague on a calm day and crisp in a storm.
  var EXTENT_REF_SPEED_MS = 5.5;

  function bandHeight(i){ return BAND_BASE_H * Math.pow(BAND_RATIO, i); }

  //`opts.wind` is a WindField, `opts.renderer` a THREE.WebGLRenderer.
  //`opts.resolution` is texels per BAND edge; the atlas is twice that square. 512 gives a
  //4 MB RG16F atlas and a 15 m grass band; 1024 gives 16 MB and 31 m. That is the whole
  //trade — grass draw distance against texture memory — and nothing else moves with it.
  function WindBendField(opts){
    opts = opts || {};
    this.renderer   = opts.renderer;
    this.wind       = opts.wind;
    this.resolution = opts.resolution || 512;
    this.taps       = opts.taps || 16;
    //'physical' — the 16-tap plant-dynamics convolution, the module's own answer.
    //'stylised' — one quasi-static tap times a travelling sinusoid at the band's own frequency,
    //             which is what the big engines ship. A LOOK, chosen knowingly; see _applyStyle.
    this.style      = opts.style === 'stylised' ? 'stylised' : 'physical';
    this.styleAmp   = opts.styleAmp != null ? opts.styleAmp : 0.30;
    this.octaves    = (opts.wind && opts.wind.options && opts.wind.options.octaves) || 5;
    this.enabled    = true;

    //One species descriptor per band. plantForHeight() derives the natural frequency, the
    //damping and the turbulence scale from the height alone — the same one law the authoring
    //surface rests on, so a band cannot disagree with a plant that reads it.
    this.bands = [];
    for(var i = 0; i < BANDS; i++){
      var h = bandHeight(i);
      this.bands.push({
        heightM: h,
        plant:   this.wind.plantForHeight(h, this.taps, EXTENT_REF_SPEED_MS),
        //Sized from the TURBULENCE LENGTH, not from the plant height — those stopped being the
        //same thing when the scale law became U/fn. At the reference speed a grass band comes
        //out ~90 m across and a canopy band ~730 m, which is about the draw distance each of
        //those classes of plant wanted anyway.
        extentM: this.resolution *
                 this.wind.scaleForHeight(h, EXTENT_REF_SPEED_MS) / TEXELS_PER_EDDY,
        origin:  new THREE.Vector2(),
        taps:    new Float64Array(this.taps * 2)
      });
    }

    this._build();
  }

  var P = WindBendField.prototype;

  P._build = function(){
    var res = this.resolution, oct = this.octaves, taps = this.taps, i;

    //RG is all a drag vector needs, and half float is plenty: the values are |wind|^2 in
    //(m/s)^2, so a hurricane is 900 and the precision there is about 0.5 — four orders of
    //magnitude finer than anything a bending plant can show.
    this.target = new THREE.WebGLRenderTarget(res * 2, res * 2, {
      type: THREE.HalfFloatType,
      format: (THREE.RGFormat != null ? THREE.RGFormat : THREE.RGBAFormat),
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false
    });

    function vec2s(n){ var a = []; for(var k = 0; k < n; k++) a.push(new THREE.Vector2()); return a; }
    function zeros(n){ var a = []; for(var k = 0; k < n; k++) a.push(0); return a; }

    //THE BAKE'S OWN uniforms — rewritten four times a frame, once per band.
    this._bake = {
      uWindPhase:     { value: vec2s(oct) },
      //The gust band. ONE scale and one phase set for every band, because the large-scale
      //structure belongs to the boundary layer rather than to any particular plant — which is
      //also what makes a single front cross grass and treeline together.
      uWindGustPhase:     { value: vec2s(oct) },
      uWindGustScaleM:    { value: (this.wind.options && this.wind.options.gustScaleM) || 40 },
      uWindGustIntensity: { value: 0 },
      uWindTapOffset: { value: vec2s(taps) },
      uWindTapWeight: { value: zeros(taps) },
      uWindPlantScale:{ value: 1 },
      uWindSpeed:     { value: 0 },
      uWindDirRad:    { value: 0 },
      uWindIntensity: { value: 0 },
      uWindSeed:      { value: (this.wind.options && this.wind.options.seed) || 1337 },
      uBandOrigin:    { value: new THREE.Vector2() },
      uBandSizeM:     { value: new THREE.Vector2() },
      //THE STYLISED CHARACTER. Zero amplitude is off, and off is the default, so a world that
      //never asks for it pays one multiply-add per texel. See _styleWave().
      uWindStyleAmp:  { value: 0 },
      uWindStyleWave: { value: new THREE.Vector3() }
    };

    //THE CONSUMERS' uniforms — the shared bus ObjectMaterial splices into every adopted
    //material by reference, so one write here reaches the whole world.
    this.uniforms = {
      u_alandWindBend:        { value: this.target.texture },
      u_alandWindBandOrigin:  { value: vec2s(BANDS) },
      u_alandWindBandInvSize: { value: vec2s(BANDS) },
      u_alandWindBandBase:    { value: BAND_BASE_H },
      u_alandWindBandRatio:   { value: BAND_RATIO },
      u_alandWindInvRes:      { value: 1 / res },
      u_alandWindOn:          { value: 0 }
    };
    for(i = 0; i < BANDS; i++)
      this.uniforms.u_alandWindBandInvSize.value[i].set(1 / this.bands[i].extentM,
                                                        1 / this.bands[i].extentM);

    var lib = ALand.runtime.shaders && ALand.runtime.shaders.windLib;
    if(!lib) throw new Error('WindBendField: runtime/shading/wind-shaders.js not loaded ' +
                             '(generated from src/glsl/wind/wind.glsl by create-shader.py)');

    //A RawShaderMaterial declaring everything itself: no three prefix to reason about, and the
    //version string is still emitted, so `#if __VERSION__ >= 300` takes the exact-hash branch.
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      depthTest: false, depthWrite: false,
      uniforms: this._bake,
      vertexShader: [
        'in vec3 position;',
        'in vec2 uv;',
        'out vec2 vUv;',
        'void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }'
      ].join('\n'),
      fragmentShader: [
        'precision highp float;',
        'precision highp int;',
        '#define WIND_OCTAVES ' + oct,
        '#define WIND_TAPS ' + taps,
        lib,
        'in vec2 vUv;',
        'layout(location = 0) out vec4 outColor;',
        'uniform vec2  uWindPhase[WIND_OCTAVES];',
        'uniform vec2  uWindTapOffset[WIND_TAPS];',
        'uniform float uWindTapWeight[WIND_TAPS];',
        'uniform float uWindPlantScale, uWindSpeed, uWindDirRad, uWindIntensity;',
        'uniform int   uWindSeed;',
        'uniform vec2  uBandOrigin, uBandSizeM;',
        'uniform vec2  uWindGustPhase[WIND_OCTAVES];',
        'uniform float uWindGustScaleM, uWindGustIntensity;',
        'uniform float uWindStyleAmp;',
        'uniform vec3  uWindStyleWave;',
        'void main(){',
        '  vec2 world = uBandOrigin + vUv * uBandSizeM;',
        //ONCE per texel, then reused across all 16 taps — the gust is quasi-static to any plant
        //that reads this field, so resolving it per tap would cost 16x for no difference.
        '  float gust = windGustMul(world, uWindGustScaleM, uWindGustIntensity, uWindSeed,',
        '                           uWindGustPhase);',
        '  vec2 drag = windBend(world, uWindPlantScale, uWindSpeed * gust, uWindDirRad,',
        '                       uWindIntensity, uWindSeed, uWindPhase,',
        '                       uWindTapOffset, uWindTapWeight);',
        //THE STYLISED CHARACTER, as ONE TRAVELLING WAVE rather than a per-plant phase.
        //
        //The strawman in wind-preview.html hashes the phase off each plant's base position, the
        //way SpeedTree/Crytek/Unreal do. That is the one thing this module has always refused —
        //give every plant its own clock and a gust stops SWEEPING across a treeline and every
        //tree shivers alone. So the phase here is a plane wave in world space instead:
        //
        //    sin(w t - k . x),  w = 2 pi fn,  |k| = 2 pi / L,  k along the wind
        //
        //and since L = U/fn, the crest travels at w/|k| = fn * L = U — the wind speed, exactly.
        //It is Taylor\'s hypothesis applied to a single sinusoid, so the wave sweeps downwind at
        //the right rate and neighbouring plants stay in step. Same trick, no lost coherence.
        //
        //⚠ The time half arrives ALREADY WRAPPED into [0, 2pi) from the CPU in f64. Never hand a
        //shader a raw clock: an f32 t has lost sub-second resolution within a day and the whole
        //thing visibly freezes. Same rule the advection phases follow.
        '  if(uWindStyleAmp > 0.0)',
        '    drag *= 1.0 + uWindStyleAmp * sin(uWindStyleWave.x + dot(world, uWindStyleWave.yz));',
        '  outColor = vec4(drag, 0.0, 1.0);',
        '}'
      ].join('\n')
    });

    this._scene = new THREE.Scene();
    this._scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material));
    this._camera = new THREE.Camera();

    //Scratch for saving the renderer's viewport and scissor across the bake. Allocated once:
    //update() runs every frame and this must not churn.
    this._savedViewport = new THREE.Vector4();
    this._savedScissor  = new THREE.Vector4();
  };

  //ONE TRAVELLING WAVE, per band, in world space.
  //
  //    sin(w t - k . x),   w = 2 pi fn,   k = (2 pi / L) * downwind unit
  //
  //`fn` and `L` are the band's own, so grass ripples near 3 Hz and a canopy near 0.3, and
  //because L = U/fn the crest travels at fn * L = U — the wind speed. A plant does not need a
  //phase of its own: standing further downwind IS the phase, which is the same reason the
  //advected field makes a gust cross a treeline in sequence.
  //
  //⚠ WRAP THE TIME TERM HERE, IN f64, and hand the shader a value in [0, 2pi). A raw clock in
  //f32 loses sub-second resolution within a day of world time and the sway visibly freezes —
  //the trap `phases()` exists to avoid, and it applies just as much to one sinusoid.
  P._styleWave = function(timeSeconds, band, st, u){
    var fn = band.plant.naturalHz;
    var L  = Math.max(band.plant.turbulenceScaleM, 1e-3);
    //REAL seconds, not world seconds — a plant's own oscillation is a physical rate, exactly
    //as the convolution's lags are. An 8x calendar must not make a tree wave eight times faster.
    var ts = (this.wind.options && this.wind.options.timeScale > 0) ? this.wind.options.timeScale : 1;
    var w  = 2 * Math.PI * fn;
    var ph = (w * (timeSeconds / ts)) % (2 * Math.PI);
    if(ph < 0) ph += 2 * Math.PI;
    //Downwind unit vector, the same construction windAt uses: dirDeg is where it comes FROM.
    var rad = st.dirDeg * Math.PI / 180;
    var kx = -Math.sin(rad), kz = -Math.cos(rad), kk = 2 * Math.PI / L;
    //Minus, so the crest travels WITH the wind rather than against it.
    u.uWindStyleAmp.value = this.styleAmp;
    u.uWindStyleWave.value.set(ph, -kx * kk, -kz * kk);
  };

  //Bake the atlas for this instant, centred on (centerX, centerZ) — the camera, normally.
  //
  //THE ORIGIN IS SNAPPED TO A TEXEL, and that is load-bearing rather than tidy. Unsnapped, a
  //camera drifting by a fraction of a texel resamples the whole field every frame and the grass
  //crawls with a motion that has nothing to do with the wind. It is the same failure, and the
  //same fix, as the sun cascade's snap — and that one took eight rounds to find, so it is
  //written down here instead of rediscovered.
  P.update = function(timeSeconds, centerX, centerZ){
    if(!this.enabled || !this.renderer) return;
    var wind = this.wind, res = this.resolution;
    var st = wind.state(timeSeconds);
    var u = this._bake, i, k;

    u.uWindSpeed.value     = st.speedMs;
    u.uWindGustIntensity.value = st.turbulenceIntensity *
      ((wind.options && wind.options.gustIntensityRatio != null) ? wind.options.gustIntensityRatio : 0.9);
    //Global, so it is computed once for all four bands rather than inside the loop.
    var gph = wind.gustPhases(timeSeconds);
    for(k = 0; k < this.octaves; k++) u.uWindGustPhase.value[k].set(gph[k * 2], gph[k * 2 + 1]);
    u.uWindDirRad.value    = st.dirDeg * Math.PI / 180;
    u.uWindIntensity.value = st.turbulenceIntensity;

    //⚠ SAVE AND RESTORE THE VIEWPORT AND THE SCISSOR, and do it by ASKING the renderer rather
    //than by reconstructing them. This bake borrows the renderer mid-frame — it runs from
    //land-terrain's tick, before the scene is drawn — so anything it leaves changed is what the
    //whole frame renders with.
    //
    //The first version restored the viewport as
    //    setViewport(0, 0, domElement.width, domElement.height)
    //which is WRONG on any display whose pixel ratio is not 1. `domElement.width` is the
    //BACKING BUFFER size (CSS size x pixelRatio) while setViewport takes LOGICAL units and
    //three multiplies by the pixel ratio itself — so on a HiDPI or scaled display the viewport
    //came out twice too large and the host's camera looked completely broken for the rest of
    //the frame. It survived every headless test because headless runs at pixelRatio 1, where
    //the two numbers happen to be equal. getViewport() cannot get this wrong.
    var prevTarget  = this.renderer.getRenderTarget();
    var prevScissor = this.renderer.getScissorTest();
    this.renderer.getViewport(this._savedViewport);
    this.renderer.getScissor(this._savedScissor);
    this.renderer.setRenderTarget(this.target);

    for(i = 0; i < this.bands.length; i++){
      var b = this.bands[i];

      //THE TURBULENCE LENGTH TRACKS THE LIVE WIND, because the law is "size the eddies so they
      //arrive at the plant's own frequency" and arrival depends on how fast they are moving.
      //Only this one number moves: the lags and the impulse-response weights are properties of
      //the plant alone, so rebuilding the whole descriptor per frame would allocate for nothing.
      b.plant.turbulenceScaleM = Math.max(st.speedMs, 0.05) / b.plant.naturalHz;

      //Each band advects at its OWN turbulence scale, so the phases are per band too — a
      //single phase array would put the grass field and the canopy field on one lattice and
      //quietly undo the entire height-scaling finding.
      var ph = wind.phases(timeSeconds, st, b.plant.turbulenceScaleM);
      for(k = 0; k < this.octaves; k++) u.uWindPhase.value[k].set(ph[k * 2], ph[k * 2 + 1]);

      wind.tapOffsets(timeSeconds, b.plant, b.taps);
      for(k = 0; k < this.taps; k++) u.uWindTapOffset.value[k].set(b.taps[k * 2], b.taps[k * 2 + 1]);
      for(k = 0; k < this.taps; k++) u.uWindTapWeight.value[k] = b.plant.weights[k] || 0;
      u.uWindPlantScale.value = b.plant.turbulenceScaleM;

      //THE STYLISED PATH REPLACES THE CONVOLUTION, it does not sit on top of it — the sine IS
      //the plant's dynamics in this mode, so leaving the 16-tap impulse response underneath
      //would apply the ring twice. Collapsing to a single unit-weight tap at zero offset makes
      //windBend() return the instantaneous drag, which is the quasi-static forcing the big
      //engines modulate. Done by rewriting the weights rather than by recompiling with
      //WIND_TAPS 1, so the mode is a live toggle rather than a reload — the cost is 15 noise
      //evaluations thrown away per texel, deliberately, and the bake holds 60 fps at 4096²
      //with all sixteen doing real work.
      if(this.style === 'stylised'){
        for(k = 0; k < this.taps; k++){
          u.uWindTapWeight.value[k] = k === 0 ? 1 : 0;
          u.uWindTapOffset.value[k].set(0, 0);
        }
        this._styleWave(timeSeconds, b, st, u);
      } else {
        u.uWindStyleAmp.value = 0;
      }

      var texel = b.extentM / res;
      var ox = Math.floor((centerX - b.extentM * 0.5) / texel) * texel;
      var oz = Math.floor((centerZ - b.extentM * 0.5) / texel) * texel;
      b.origin.set(ox, oz);
      u.uBandOrigin.value.set(ox, oz);
      u.uBandSizeM.value.set(b.extentM, b.extentM);
      this.uniforms.u_alandWindBandOrigin.value[i].set(ox, oz);

      //Quadrant (i&1, i>>1) of the 2x2 atlas. The half-texel inset that keeps a bilinear fetch
      //from reaching across into the neighbouring band lives in windBandUV(), on the read side.
      //
      //⚠⚠ THE QUADRANT RECT GOES ON THE RENDER TARGET, NEVER THROUGH renderer.setViewport().
      //
      //`setViewport` takes LOGICAL units and three multiplies by the pixel ratio itself. A
      //render target has no pixel ratio — it is texels — so on a pixelRatio 2 display
      //setViewport(cx, cy, 512, 512) became a GL viewport of 1024x1024, the full atlas. The
      //scissor still confined the WRITES to the quadrant, so the output looked completely
      //normal: a full, plausible, correctly-shaped wind field. But the quad was rasterised
      //across the whole atlas, so each quadrant received only the QUARTER of vUv that matched
      //where it sat —
      //
      //    band 0  vUv 0.00 → 0.50      band 1  vUv.x 0.50 → 1.00
      //    band 2  vUv.y 0.50 → 1.00    band 3  vUv 0.50 → 1.00
      //
      //— and `world = uBandOrigin + vUv * uBandSizeM` then resolved to the wrong ground in
      //every texel: the field COMPRESSED 2x and offset differently per band. Compressed in
      //space is faster in time under advection, which is why greenfield's trees moved back and
      //forth two to three times a second while every node test insisted on 0.3 Hz.
      //
      //⚠ IT IS INVISIBLE AT pixelRatio 1, so every headless test passed and the preview's own
      //GPU-vs-CPU parity check reported 0.999. Exactly the same blind spot, on exactly the same
      //call, as the viewport-restore bug recorded in WIND.md — that one broke the host's camera
      //and got caught in a day; this one quietly broke the field and took a month.
      //
      //setRenderTarget applies `target.viewport` and `target.scissor` VERBATIM, with no pixel
      //ratio anywhere, which is the whole reason to route it through the target.
      var cx = (i % 2) * res, cy = Math.floor(i / 2) * res;
      this.target.viewport.set(cx, cy, res, res);
      this.target.scissor.set(cx, cy, res, res);
      this.target.scissorTest = true;
      this.renderer.setRenderTarget(this.target);
      this.renderer.render(this._scene, this._camera);
    }

    //⚠ RELEASE THE TARGET'S OWN SCISSOR TEST. It is a property of the render target, not of the
    //renderer, so it outlives this function and every later bind of this target would inherit a
    //stale quadrant — the same longer-fuse shape as the scissor-rect note below.
    this.target.scissorTest = false;
    this.target.viewport.set(0, 0, this.target.width, this.target.height);
    this.target.scissor.set(0, 0, this.target.width, this.target.height);

    //Everything back, including the scissor RECT — restoring only the scissor TEST leaves a
    //stale rectangle behind for whoever turns the test on next, which is the same bug waiting
    //with a longer fuse.
    this.renderer.setRenderTarget(prevTarget);
    this.renderer.setViewport(this._savedViewport);
    this.renderer.setScissor(this._savedScissor);
    this.renderer.setScissorTest(prevScissor);
    this.uniforms.u_alandWindOn.value = 1;
  };

  P.dispose = function(){
    if(this.target) this.target.dispose();
    if(this.material) this.material.dispose();
    this.uniforms.u_alandWindOn.value = 0;
  };

  WindBendField.BANDS           = BANDS;
  WindBendField.BAND_BASE_H     = BAND_BASE_H;
  WindBendField.BAND_RATIO      = BAND_RATIO;
  WindBendField.TEXELS_PER_EDDY = TEXELS_PER_EDDY;
  WindBendField.bandHeight      = bandHeight;

  ALand.runtime.WindBendField = WindBendField;

})();
